// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: CAN-DBC Subcommand (`msx dbc <action> [files...]`).
 */

import {
  computeCanBusUtilization,
  dbcToAutosarArxml,
  dbcToModelica,
  lintDbc,
  lowerDbcToDae,
  parseDbc,
} from "@modelscript/can-dbc";
import { printArenaDAE } from "@modelscript/runtime";
import path from "node:path";
import type { CommandModule } from "yargs";
import {
  formatLintSeverity,
  hasErrorDiagnostics,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

const DBC_ACTIONS = ["inspect", "summary", "lint", "to-dae", "to-arxml", "to-modelica"] as const;

export const DbcCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "dbc <action> [files...]",
  describe: "Inspect, lint, lower to DAE, and project Vector CAN / CAN-FD DBC databases (.dbc)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | summary | lint | to-dae | to-arxml | to-modelica",
        choices: DBC_ACTIONS,
        demandOption: true,
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input Vector CAN DBC file(s) (.dbc)",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output destination file path",
      })
      .option("baudrate", {
        type: "number",
        describe: "Override CAN bus baudrate [bps] for bus utilization checks",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "summary");
    const files = (argv["files"] as string[]) ?? [];
    const baudrateOverride = typeof argv["baudrate"] === "number" ? argv["baudrate"] : undefined;
    const outArg = argv["out"] ? String(argv["out"]) : undefined;

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "Error: At least one CAN DBC file (.dbc) is required.",
    });

    for (const { rawFile, baseName, content } of inputs) {
      const doc = parseDbc(content, path.basename(rawFile));

      switch (action) {
        case "inspect": {
          const bus = computeCanBusUtilization(doc, { baudrate: baudrateOverride });
          console.log(`[CAN-DBC] File: ${path.basename(rawFile)}`);
          console.log(`  Version:      ${doc.version || "(unset)"}`);
          console.log(`  Baudrate:     ${bus.baudrate} bps (est. load: ${bus.utilizationPct.toFixed(2)}%)`);
          console.log(`  ECU Nodes:    ${doc.nodes.map((n) => n.name).join(", ") || "(none)"}`);
          console.log(`  Messages:     ${doc.messages.length}`);
          for (const msg of doc.messages) {
            const idHex = `0x${msg.id.toString(16).toUpperCase()}`;
            console.log(
              `    - ${msg.name} (${idHex}${msg.isExtended ? " ext" : ""}, DLC=${msg.dlc}, TX=${msg.transmitter}): ${msg.signals.length} signal(s)`,
            );
            for (const sig of msg.signals) {
              const mux =
                sig.muxIndicator === "M"
                  ? " [M]"
                  : typeof sig.muxIndicator === "number"
                    ? ` [m${sig.muxIndicator}]`
                    : "";
              console.log(
                `        * ${sig.name}${mux}: ${sig.startBit}|${sig.bitLength} (${sig.byteOrder}, ${sig.isSigned ? "signed" : "unsigned"}) scale=${sig.factor} offset=${sig.offset} [${sig.min}..${sig.max}] ${sig.unit}`,
              );
            }
          }
          break;
        }

        case "summary": {
          const totalSignals = doc.messages.reduce((sum, m) => sum + m.signals.length, 0);
          const bus = computeCanBusUtilization(doc, { baudrate: baudrateOverride });
          console.log(`CAN-DBC Summary: ${baseName}`);
          console.log(`  ECU Nodes:       ${doc.nodes.length}`);
          console.log(`  Messages:        ${doc.messages.length}`);
          console.log(`  Signals:         ${totalSignals}`);
          console.log(`  Baudrate:        ${bus.baudrate} bps`);
          console.log(`  Bus Utilization: ${bus.utilizationPct.toFixed(2)}%`);
          break;
        }

        case "lint": {
          const diagnostics = lintDbc(doc, { baudrate: baudrateOverride });
          if (diagnostics.length === 0) {
            console.log(`[PASS] ${rawFile}: No CAN-DBC lint violations found.`);
          } else {
            console.log(`[CAN-DBC Linter] ${rawFile}: ${diagnostics.length} diagnostic(s) found:`);
            for (const d of diagnostics) {
              const lineStr = d.line ? `line ${d.line}` : "global";
              console.log(`  [${lineStr}] ${formatLintSeverity(d.severity, "bracket")} [${d.code}] ${d.message}`);
            }
            if (hasErrorDiagnostics(diagnostics)) {
              process.exitCode = 1;
            }
          }
          break;
        }

        case "to-dae": {
          const dae = lowerDbcToDae(doc, { baudrate: baudrateOverride });
          const printed = printArenaDAE(dae);
          writeOrPreviewTextOutput(printed, outArg, {
            writtenMessage: (resolvedPath) => `[CAN-DBC -> DAE] Written to ${resolvedPath}`,
          });
          break;
        }

        case "to-arxml": {
          const arxml = dbcToAutosarArxml(doc);
          writeOrPreviewTextOutput(arxml, outArg, {
            writtenMessage: (resolvedPath) => `[CAN-DBC -> AUTOSAR ARXML] Written to ${resolvedPath}`,
          });
          break;
        }

        case "to-modelica": {
          const mo = dbcToModelica(doc, { modelName: baseName });
          writeOrPreviewTextOutput(mo, outArg, {
            writtenMessage: (resolvedPath) => `[CAN-DBC -> Modelica] Written to ${resolvedPath}`,
          });
          break;
        }
      }
    }
  },
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  amlToModelica,
  amlToSsp,
  amlToSysML2,
  lintAutomationML,
  lowerAutomationMLToDae,
  parseAutomationML,
  runAmlVirtualCommissioning,
} from "@modelscript/automationml";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const AutomationMLCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "aml <action> [files...]",
  aliases: ["automationml", "caex"],
  describe:
    "Inspect, validate, virtually commission, lower to DAE, and project IEC 62714 AutomationML / CAEX models (.aml, .caex, .amlx)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | lint | commission | to-ssp | to-sysml | to-modelica | to-dae",
        choices: ["inspect", "lint", "commission", "to-ssp", "to-sysml", "to-modelica", "to-dae"],
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input AutomationML / CAEX files (.aml, .caex, .amlx)",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output file path",
      })
      .option("cycles", {
        type: "number",
        default: 20,
        describe: "Number of scan cycles for virtual commissioning",
      })
      .option("dt", {
        type: "number",
        default: 10,
        describe: "Cycle time step in milliseconds for virtual commissioning",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "Error: No input files provided.",
    });

    for (const { rawFile: file, content } of inputs) {
      const doc = parseAutomationML(content, file);

      switch (action) {
        case "inspect": {
          console.log(`AutomationML Document: ${doc.fileName || path.basename(file)} (CAEX ${doc.schemaVersion})`);
          console.log(`  Instance Hierarchies (${doc.instanceHierarchies.length}):`);
          for (const ih of doc.instanceHierarchies) {
            console.log(`    - ${ih.name}: ${ih.elements.length} root element(s)`);
          }
          console.log(`  SystemUnitClassLibs: ${doc.systemUnitClassLibs.length}`);
          console.log(`  RoleClassLibs: ${doc.roleClassLibs.length}`);
          console.log(`  InterfaceClassLibs: ${doc.interfaceClassLibs.length}`);
          break;
        }

        case "lint": {
          const diagnostics = lintAutomationML(doc);
          if (diagnostics.length === 0) {
            console.log(`[PASS] ${file}: 0 IEC 62714 diagnostics detected.`);
          } else {
            console.log(`Found ${diagnostics.length} diagnostic(s) in ${file}:`);
            for (const d of diagnostics) {
              console.log(
                `  [${file}:${d.range.startLine}:${d.range.startColumn}] ${formatLintSeverity(d.severity, "plain")} [${d.code}]: ${d.message}`,
              );
            }
          }
          break;
        }

        case "commission": {
          const cycles = (argv["cycles"] as number) ?? 20;
          const dtMs = (argv["dt"] as number) ?? 10;
          const result = runAmlVirtualCommissioning(doc, { cycles, dtMs });
          console.log(
            `Virtual Commissioning Complete (${result.cycles} cycles @ ${result.dtMs}ms = ${result.totalTimeMs}ms):`,
          );
          console.log(`  Interlock Status: ${result.interlockStatus}`);
          console.log(`  Final Signals:`, JSON.stringify(result.finalSignals, null, 2));
          break;
        }

        case "to-ssp": {
          const ssd = amlToSsp(doc);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(ssd, outPath, {
            writtenMessage: (_resolvedPath, rawOut) => `Saved SSP (.ssd) to: ${rawOut}`,
          });
          break;
        }

        case "to-sysml": {
          const sysml = amlToSysML2(doc);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(sysml, outPath, {
            writtenMessage: (_resolvedPath, rawOut) => `Saved SysML v2 to: ${rawOut}`,
          });
          break;
        }

        case "to-modelica": {
          const mo = amlToModelica(doc);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(mo, outPath, {
            writtenMessage: (_resolvedPath, rawOut) => `Saved Modelica 3.x to: ${rawOut}`,
          });
          break;
        }

        case "to-dae": {
          const arena = lowerAutomationMLToDae(doc);
          console.log(`Lowered AutomationML to DAE Arena:`);
          console.log(`  Variables: ${arena.getVarCount()}`);
          console.log(`  Equations: ${arena.getEqCount()}`);
          break;
        }

        default:
          throw new CliError(`Unknown action: ${action}`, {
            exitCode: 1,
            code: "UNKNOWN_ACTION",
          });
      }
    }
  },
};

// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  auditCpsArchitectureCompliance,
  lintOscalDocument,
  oscalToReqif,
  oscalToSysML2,
  parseOscal,
  resolveOscalProfile,
  serializeOscal,
} from "@modelscript/oscal";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import {
  formatLintSeverity,
  resolveCliInputFiles,
  writeOrPreviewTextOutput,
} from "../util/language-command-helpers.js";

export const OscalCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "oscal <action> [files...]",
  describe:
    "Inspect, resolve profiles, verify NIST SP 800-53 / SP 800-82 CPS compliance, convert, and project NIST OSCAL models (.oscal.json, .oscal.yaml, .oscal.xml)",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: inspect | verify | resolve | audit-cps | convert | to-sysml | to-reqif",
        choices: ["inspect", "verify", "resolve", "audit-cps", "convert", "to-sysml", "to-reqif"],
      })
      .positional("files", {
        type: "string",
        array: true,
        describe: "Input OSCAL files (.oscal.json, .oscal.yaml, .oscal.xml, .oscal)",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output file path",
      })
      .option("format", {
        type: "string",
        choices: ["json", "yaml", "xml"],
        default: "json",
        describe: "Target serialization format for 'convert'",
      });
  },
  handler: async (argv) => {
    const action = argv["action"] as string;
    const files = (argv["files"] as string[]) ?? [];

    const inputs = resolveCliInputFiles(files, {
      emptyErrorMessage: "Error: No input files provided.",
      notFoundErrorMessage: (absPath) => `Error: File not found: ${absPath}`,
    });

    for (const { rawFile: file, content } of inputs) {
      const doc = parseOscal(content, file);

      const components = doc.systemImplementation?.components ?? doc.components ?? [];
      const implementedRequirements = doc.controlImplementation?.implementedRequirements ?? [];

      switch (action) {
        case "inspect": {
          console.log(`OSCAL Document: ${doc.metadata.title} (${doc.kind})`);
          console.log(`  UUID: ${doc.uuid}`);
          console.log(`  OSCAL Version: ${doc.metadata.oscalVersion}`);
          console.log(`  Controls: ${(doc.controls ?? []).length}`);
          console.log(`  Components: ${components.length}`);
          console.log(`  Implemented Requirements: ${implementedRequirements.length}`);
          console.log(`  Findings: ${(doc.findings ?? []).length}`);
          console.log(`  POA&M Items: ${(doc.poamItems ?? []).length}`);
          break;
        }

        case "verify": {
          const diagnostics = lintOscalDocument(doc);
          if (diagnostics.length === 0) {
            console.log(`[PASS] ${file}: 0 NIST OSCAL constraint or CPS compliance diagnostics detected.`);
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

        case "resolve": {
          const resolved = resolveOscalProfile(doc);
          const jsonOut = JSON.stringify(resolved, null, 2);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(jsonOut, outPath, {
            writtenMessage: (_resolvedPath, rawOut) =>
              `Saved resolved OSCAL catalog (${resolved.controls.length} controls) to: ${rawOut}`,
          });
          break;
        }

        case "audit-cps": {
          const archComponents = components.map((c) => ({
            name: c.title,
            kind: c.type,
            isSafetyCritical: c.type === "plc" || c.type === "ied" || c.type === "ot-controller",
          }));
          const report = auditCpsArchitectureCompliance(doc, archComponents);
          console.log(JSON.stringify(report, null, 2));
          break;
        }

        case "convert": {
          const format = ((argv["format"] as string) || "json") as "json" | "yaml" | "xml";
          const serialized = serializeOscal(doc, format);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(serialized, outPath, {
            writtenMessage: (_resolvedPath, rawOut) => `Converted OSCAL to ${format.toUpperCase()}: ${rawOut}`,
          });
          break;
        }

        case "to-sysml": {
          const sysml = oscalToSysML2(doc);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(sysml, outPath, {
            writtenMessage: (_resolvedPath, rawOut) => `Saved SysML v2 security specification to: ${rawOut}`,
          });
          break;
        }

        case "to-reqif": {
          const reqif = oscalToReqif(doc);
          const outPath = argv["out"] as string | undefined;
          writeOrPreviewTextOutput(reqif, outPath, {
            writtenMessage: (_resolvedPath, rawOut) => `Saved ReqIF XML to: ${rawOut}`,
          });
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

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: ISO 26262 Tool Qualification & SOTIF Subcommand (`msx qualify <classify|dossier>`).
 */

import {
  classifyToolConfidenceLevel,
  generateIso26262QualificationDossier,
  getRequiredQualificationMethods,
  renderQualificationDossierMarkdown,
  type AutomotiveAsil,
  type QualificationDossierInput,
  type ToolErrorDetectionLevel,
  type ToolImpactLevel,
} from "@modelscript/exchange";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

const QUALIFY_ACTIONS = ["classify", "dossier"] as const;
const TI_VALUES = ["TI1", "TI2"] as const;
const TD_VALUES = ["TD1", "TD2", "TD3"] as const;
const ASIL_VALUES = ["QM", "ASIL_A", "ASIL_B", "ASIL_C", "ASIL_D"] as const;
const FORMAT_VALUES = ["json", "md"] as const;

export const QualifyCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "qualify <action>",
  describe: "ISO 26262-8 Tool Confidence Level (TCL) classification and ASIL-D / SOTIF qualification dossier generator",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        type: "string",
        describe: "Action to perform: classify | dossier",
        choices: QUALIFY_ACTIONS,
        demandOption: true,
      })
      .option("ti", {
        type: "string",
        describe: "Tool Impact level (ISO 26262-8): TI1 | TI2",
        choices: TI_VALUES,
        default: "TI2",
      })
      .option("td", {
        type: "string",
        describe: "Tool Error Detection level (ISO 26262-8): TD1 | TD2 | TD3",
        choices: TD_VALUES,
        default: "TD3",
      })
      .option("asil", {
        type: "string",
        describe: "Target Automotive Safety Integrity Level: QM | ASIL_A | ASIL_B | ASIL_C | ASIL_D",
        choices: ASIL_VALUES,
        default: "ASIL_D",
      })
      .option("out", {
        alias: ["o", "output"],
        type: "string",
        describe: "Output file path for generated report",
      })
      .option("format", {
        alias: ["f"],
        type: "string",
        describe: "Output format: json | md",
        choices: FORMAT_VALUES,
        default: "md",
      })
      .option("sign-ed25519", {
        type: "boolean",
        describe: "Cryptographically sign the dossier DigitalThreadProofManifest using Ed25519",
        default: false,
      })
      .option("tool-name", {
        type: "string",
        describe: "Override software tool name in qualification dossier",
      })
      .option("tool-version", {
        type: "string",
        describe: "Override software tool version in qualification dossier",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "classify");
    const ti = String(argv["ti"] ?? "TI2") as ToolImpactLevel;
    const td = String(argv["td"] ?? "TD3") as ToolErrorDetectionLevel;
    const asil = String(argv["asil"] ?? "ASIL_D") as AutomotiveAsil;
    const format = String(argv["format"] ?? "md") as "json" | "md";
    const outArg = argv["out"] ? String(argv["out"]) : undefined;
    const signEd25519 = Boolean(argv["sign-ed25519"] ?? argv["signEd25519"] ?? false);
    const toolName = typeof argv["tool-name"] === "string" ? argv["tool-name"] : undefined;
    const toolVersion = typeof argv["tool-version"] === "string" ? argv["tool-version"] : undefined;

    if (action === "classify") {
      const tcl = classifyToolConfidenceLevel(ti, td);
      const requiredMethods = getRequiredQualificationMethods(tcl, asil);
      const payload = { ti, td, asil, tcl, requiredMethods };
      const rendered =
        format === "json"
          ? JSON.stringify(payload, null, 2)
          : [
              `ISO 26262-8 Tool Confidence Level Classification`,
              `  Tool Impact (TI):        ${ti}`,
              `  Error Detection (TD):    ${td}`,
              `  Target ASIL:             ${asil}`,
              `  Classified TCL:          ${tcl}`,
              `  Qualification Methods:   ${requiredMethods.length > 0 ? requiredMethods.join(", ") : "None (TCL1 / QM)"}`,
            ].join("\n");

      if (outArg) {
        const resolved = path.resolve(process.cwd(), outArg);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, rendered, "utf-8");
        console.log(`[qualify] Written classification report to ${resolved}`);
      } else {
        console.log(rendered);
      }
      return;
    }

    const input: QualificationDossierInput = {
      targetAsil: asil,
      signEd25519,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(toolVersion !== undefined ? { toolVersion } : {}),
    };
    const dossier = generateIso26262QualificationDossier(input);
    const rendered = format === "json" ? JSON.stringify(dossier, null, 2) : renderQualificationDossierMarkdown(dossier);

    if (outArg) {
      const resolved = path.resolve(process.cwd(), outArg);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, rendered, "utf-8");
      console.log(`[qualify] Written ${format.toUpperCase()} qualification dossier to ${resolved}`);
    } else {
      console.log(rendered);
    }
  },
};

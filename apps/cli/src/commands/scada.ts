// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Electric SCADA Subcommand (`msx scada <action> [files...]`).
 *
 * - `msx scada compile [files...]`: Zero-Touch Electric Auto-SCADA Compiler (`.scd`, `.xml`, `.raw`, `.dnp3`, `.json`)
 * - `msx scada verify-cmd <gridFile>`: Run Formal 4-Stage Supervisory Safety Shield on a proposed command
 * - `msx scada what-if <gridFile>`: Evaluate sub-millisecond HMI what-if setpoint projection
 */

import {
  compileElectricScada,
  ElectricSafetyShield,
  evaluateFastWhatIfSurrogate,
  type ElectricTopologyModel,
  type SupervisoryCommand,
  type SupervisoryCommandKind,
} from "@modelscript/scada";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";

export const ScadaCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "scada <action> [files...]",
  describe: "Compile Electric SCADA workspaces, verify supervisory commands, and run what-if surrogates",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Action to perform (compile, verify-cmd, what-if)",
        type: "string",
        choices: ["compile", "verify-cmd", "what-if"],
        demandOption: true,
      })
      .positional("files", {
        description: "Engineering files (.scd, .cid, .raw, .dnp3, .xml, .json)",
        type: "string",
        array: true,
      })
      .option("substation", {
        type: "string",
        describe: "Substation name override",
      })
      .option("ba", {
        type: "string",
        describe: "Balancing authority identifier (default: ERCOT)",
      })
      .option("out-svg", {
        type: "string",
        describe: "Write compiled ISA-101 SLD SVG to file",
      })
      .option("out-opcua", {
        type: "string",
        describe: "Write OPC UA NodeSet2 XML to file",
      })
      .option("out-ignition", {
        type: "string",
        describe: "Write Ignition UDT JSON to file",
      })
      .option("device", {
        type: "string",
        describe: "Target device ID for verify-cmd or genId for what-if",
      })
      .option("kind", {
        type: "string",
        describe: "Supervisory command kind (BREAKER_CLOSE, BREAKER_OPEN, SETPOINT_P_MW, etc.)",
      })
      .option("value", {
        type: "number",
        describe: "Numeric value or MW delta",
      })
      .option("ac", {
        type: "boolean",
        default: true,
        describe: "Enable full Newton-Raphson AC power flow in Safety Shield",
      });
  },
  handler: async (argv) => {
    const action = String(argv["action"] ?? "compile");
    const files = (argv["files"] as string[] | undefined) ?? [];

    if (files.length === 0) {
      console.error("Error: At least one engineering file is required.");
      process.exitCode = 1;
      return;
    }

    let sclXml: string | undefined;
    let dnp3Source: string | undefined;
    let psseRaw: string | undefined;
    let cgmesXml: string | undefined;
    let gridModel: ElectricTopologyModel | undefined;

    for (const f of files) {
      const abs = path.resolve(f);
      const text = fs.readFileSync(abs, "utf8");
      const lower = abs.toLowerCase();
      if (lower.endsWith(".scd") || lower.endsWith(".cid") || lower.endsWith(".icd") || lower.endsWith(".scl")) {
        sclXml = text;
      } else if (lower.endsWith(".raw")) {
        psseRaw = text;
      } else if (lower.endsWith(".dnp3")) {
        dnp3Source = text;
      } else if (lower.endsWith(".xml")) {
        if (text.includes("<SCL")) sclXml = text;
        else if (text.includes("rdf:RDF") || text.includes("cim:")) cgmesXml = text;
        else dnp3Source = text;
      } else if (lower.endsWith(".json")) {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (Array.isArray(parsed["buses"]) && Array.isArray(parsed["branches"])) {
          gridModel = parsed as unknown as ElectricTopologyModel;
        } else {
          dnp3Source = text;
        }
      }
    }

    const compiled = compileElectricScada({
      balancingAuthority: argv["ba"] ? String(argv["ba"]) : undefined,
      substationName: argv["substation"] ? String(argv["substation"]) : undefined,
      sclXml,
      dnp3Source,
      psseRaw,
      cgmesXml,
      gridModel,
    });

    if (action === "compile") {
      if (argv["out-svg"]) {
        fs.writeFileSync(path.resolve(String(argv["out-svg"])), compiled.sld.svg, "utf8");
      }
      if (argv["out-opcua"]) {
        fs.writeFileSync(path.resolve(String(argv["out-opcua"])), compiled.sidecarExports.opcUaNodeSet2Xml, "utf8");
      }
      if (argv["out-ignition"]) {
        fs.writeFileSync(
          path.resolve(String(argv["out-ignition"])),
          JSON.stringify(compiled.sidecarExports.ignitionUdtJson, null, 2),
          "utf8",
        );
      }

      console.log(
        JSON.stringify(
          {
            substationName: compiled.substationName,
            buses: compiled.topology.buses.length,
            branches: compiled.topology.branches.length,
            breakers: compiled.topology.breakers.length,
            generators: compiled.topology.generators.length,
            tags: compiled.tags.length,
            daeBindings: compiled.daeBindings.length,
            diagnostics: compiled.diagnostics,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (action === "verify-cmd") {
      const deviceId = String(argv["device"] ?? "");
      const kind = String(argv["kind"] ?? "SETPOINT_P_MW") as SupervisoryCommandKind;
      const val = argv["value"] !== undefined ? Number(argv["value"]) : true;
      if (!deviceId) {
        console.error("Error: --device is required for verify-cmd");
        process.exitCode = 1;
        return;
      }

      const shield = new ElectricSafetyShield({ useFullAcPowerFlow: Boolean(argv["ac"]) });
      const cmd: SupervisoryCommand = {
        commandId: `CLI-${Date.now()}`,
        kind,
        targetDeviceId: deviceId,
        value: val,
        operatorId: "cli-operator",
        requestedAtMs: Date.now(),
        source: "HMI",
      };
      const verdict = shield.verifyCommand(cmd, compiled.topology);
      console.log(JSON.stringify(verdict, null, 2));
      if (!verdict.allowed) {
        process.exitCode = 2;
      }
      return;
    }

    if (action === "what-if") {
      const genId = String(argv["device"] ?? compiled.topology.generators[0]?.genId ?? "");
      const delta = Number(argv["value"] ?? 0);
      const res = evaluateFastWhatIfSurrogate(compiled.topology, genId, delta, 6);
      console.log(JSON.stringify(res, null, 2));
    }
  },
};

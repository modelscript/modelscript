// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Cross-Discipline Engineering Exchange Subcommand (`msx exchange`).
 * Actions: `detect`, `validate`, `solve`, `convert`, `render`.
 */

import { buildLandXmlAlignmentSvg, buildOpenSeesFrameSvg, buildUpfPowerDomainSvg } from "@modelscript/diagram";
import {
  auditIpXactRegisters,
  lintSystemVerilog,
  parseIbisAmi,
  parseIpXact,
  parseOpenEmsXml,
  parseSystemVerilog,
  parseUpf,
  validateIbisAmi,
  validateOpenEmsCfl,
  verifyUpfPowerIntent,
} from "@modelscript/eda";
import {
  analyzeGbXmlEnvelope,
  computeGmshQuality,
  gmshToCgns,
  gmshToGltf2,
  mjcfToSdf,
  parseAgs4,
  parseDwsimXml,
  parseGbXml,
  parseGmshMsh,
  parseLammpsInput,
  parseLandXml,
  parseMjcf,
  parseOpenSeesTcl,
  parseSap2000S2k,
  parseSdf,
  parseStaadStd,
  safToOpenSeesModel,
  sdfToMjcf,
  serializeMjcf,
  serializeSdf,
  solveDwsimFlowsheet,
  solveOpenSeesStatic,
  unpackDwsimArchive,
  validateAgs4,
  validateLammpsSimulation,
  validateLandXml,
  validateMultibodyModel,
  validateOpenSeesModel,
} from "@modelscript/exchange";
import { parseOpcUaNodeset, validateOpcUaNodeset } from "@modelscript/scada";
import fs from "node:fs";
import type { CommandModule } from "yargs";
import { writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

export type EngExchangeAction = "detect" | "validate" | "solve" | "convert" | "render";

export interface EngExchangeOptions {
  to?: string;
  output?: string;
}

export function detectExchangeFormatFromPath(filePath: string, content = ""): string {
  const low = filePath.toLowerCase();
  if (low.endsWith(".s2k")) return "sap2000";
  if (low.endsWith(".std")) return "staad";
  if (low.endsWith(".ags")) return "ags";
  if (low.endsWith(".gbxml")) return "gbxml";
  if (low.endsWith(".landxml")) return "landxml";
  if (low.endsWith(".dwxmz")) return "dwsim-archive";
  if (low.endsWith(".dwxml")) return "dwsim-xml";
  if (low.endsWith(".msh")) return "gmsh";
  if (low.endsWith(".sdf")) return "sdf";
  if (low.endsWith(".mjcf")) return "mjcf";
  if (low.endsWith(".sv") || low.endsWith(".svh")) return "systemverilog";
  if (low.endsWith(".upf")) return "upf";
  if (low.endsWith(".ami")) return "ibis-ami";
  if (low.endsWith(".nodeset2.xml")) return "opcua-nodeset";
  if (low.endsWith(".tcl") && /\b(BasicBuilder|uniaxialMaterial|elasticBeamColumn)\b/.test(content)) return "opensees";
  if (low.endsWith(".in") || low.endsWith(".lmp")) return "lammps";
  if (low.endsWith(".xml")) {
    if (content.includes("<LandXML")) return "landxml";
    if (content.includes("<gbXML")) return "gbxml";
    if (content.includes("<DWSIM_Simulation_Data")) return "dwsim-xml";
    if (content.includes("<sdf")) return "sdf";
    if (content.includes("<mujoco")) return "mjcf";
    if (content.includes("ipxact:component")) return "ipxact";
    if (content.includes("<openEMS")) return "openems";
    if (content.includes("<UANodeSet")) return "opcua-nodeset";
  }
  return "unknown";
}

export function runEngExchangeAction(
  action: EngExchangeAction,
  filePath: string,
  opts: EngExchangeOptions = {},
): unknown {
  const isBinary = filePath.toLowerCase().endsWith(".dwxmz");
  const rawBytes = isBinary ? fs.readFileSync(filePath) : null;
  const content = rawBytes ? "" : fs.readFileSync(filePath, "utf8");
  const format = detectExchangeFormatFromPath(filePath, content);

  if (action === "detect") {
    return { filePath, format };
  }

  if (action === "validate") {
    switch (format) {
      case "opensees":
        return { format, ...validateOpenSeesModel(parseOpenSeesTcl(content)) };
      case "landxml":
        return { format, ...validateLandXml(parseLandXml(content)) };
      case "ags":
        return { format, ...validateAgs4(parseAgs4(content)) };
      case "gbxml":
        return { format, envelope: analyzeGbXmlEnvelope(parseGbXml(content)) };
      case "gmsh":
        return { format, ...computeGmshQuality(parseGmshMsh(content)) };
      case "sdf": {
        const s = parseSdf(content);
        return { format, ...(s.models[0] ? validateMultibodyModel(s.models[0]) : { valid: false }) };
      }
      case "mjcf":
        return { format, ...validateMultibodyModel(parseMjcf(content)) };
      case "systemverilog":
        return { format, diagnostics: lintSystemVerilog(parseSystemVerilog(content)) };
      case "upf":
        return { format, ...verifyUpfPowerIntent(parseUpf(content)) };
      case "ipxact":
        return { format, ...auditIpXactRegisters(parseIpXact(content)) };
      case "ibis-ami":
        return { format, ...validateIbisAmi(parseIbisAmi(content)) };
      case "openems":
        return { format, ...validateOpenEmsCfl(parseOpenEmsXml(content)) };
      case "lammps":
        return { format, ...validateLammpsSimulation(parseLammpsInput(content)) };
      case "opcua-nodeset":
        return { format, ...validateOpcUaNodeset(parseOpcUaNodeset(content)) };
      default:
        return { format, valid: false, message: `No validator registered for format '${format}'.` };
    }
  }

  if (action === "solve") {
    if (format === "opensees") return { format, result: solveOpenSeesStatic(parseOpenSeesTcl(content)) };
    if (format === "sap2000")
      return { format, result: solveOpenSeesStatic(safToOpenSeesModel(parseSap2000S2k(content))) };
    if (format === "staad") return { format, result: solveOpenSeesStatic(safToOpenSeesModel(parseStaadStd(content))) };
    if (format === "dwsim-xml") return { format, result: solveDwsimFlowsheet(parseDwsimXml(content)) };
    if (format === "dwsim-archive" && rawBytes)
      return { format, result: solveDwsimFlowsheet(unpackDwsimArchive(rawBytes)) };
    throw new Error(`Solve is not supported for format '${format}'.`);
  }

  if (action === "convert") {
    const to = (opts.to ?? "").toLowerCase();
    if (format === "gmsh" && to === "cgns") return gmshToCgns(parseGmshMsh(content));
    if (format === "gmsh" && to === "gltf") return gmshToGltf2(parseGmshMsh(content));
    if (format === "sdf" && to === "mjcf") return serializeMjcf(sdfToMjcf(parseSdf(content)));
    if (format === "mjcf" && to === "sdf") return serializeSdf(mjcfToSdf(parseMjcf(content)));
    throw new Error(`Unsupported conversion '${format}' -> '${to}'.`);
  }

  if (action === "render") {
    if (format === "opensees") {
      const m = parseOpenSeesTcl(content);
      const res = validateOpenSeesModel(m).valid ? solveOpenSeesStatic(m) : undefined;
      return buildOpenSeesFrameSvg(m, res);
    }
    if (format === "landxml") {
      const doc = parseLandXml(content);
      if (!doc.alignments[0]) throw new Error("No Alignment found in LandXML.");
      return buildLandXmlAlignmentSvg(doc.alignments[0]);
    }
    if (format === "upf") {
      return buildUpfPowerDomainSvg(parseUpf(content));
    }
    throw new Error(`Render is not supported for format '${format}'.`);
  }

  throw new Error(`Unknown exchange action: ${action}`);
}

export const EngExchangeCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "exchange <action> [target]",
  describe:
    "Detect, validate, solve, convert, or render engineering exchange files (OpenSees, LandXML, DWSIM, Gmsh, SDF/MJCF, SV/UPF, OPC UA)",
  builder: (y) =>
    y
      .positional("action", {
        describe: "Action to execute",
        choices: ["detect", "validate", "solve", "convert", "render"] as const,
      })
      .positional("target", {
        describe: "Path to engineering input file",
        type: "string",
      })
      .option("to", {
        describe: "Target conversion format (cgns, gltf, mjcf, sdf)",
        type: "string",
      })
      .option("output", {
        alias: "o",
        describe: "Optional output file path",
        type: "string",
      }),
  handler: async (args) => {
    const action = String(args["action"] ?? "detect") as EngExchangeAction;
    const target = String(args["target"] ?? "");
    if (!target) {
      throw new Error("Target file path is required.");
    }
    const result = runEngExchangeAction(action, target, {
      ...(typeof args["to"] === "string" ? { to: args["to"] } : {}),
      ...(typeof args["output"] === "string" ? { output: args["output"] } : {}),
    });
    const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    writeOrPreviewTextOutput(text, typeof args["output"] === "string" ? args["output"] : undefined, {
      writtenMessage: (resolved) => `Wrote ${resolved}`,
    });
  },
};

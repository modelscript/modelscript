// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * LSP File-Extension & Content Router for Extended Engineering Exchange Formats
 * (Civil, Mechanical/CFD/Robotics, Chemical/Molecular, and EDA/IC).
 */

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
  computeGmshQuality,
  parseAgs4,
  parseGmshMsh,
  parseLammpsData,
  parseLammpsInput,
  parseLandXml,
  parseMjcf,
  parseOpenSeesTcl,
  parseSdf,
  validateAgs4,
  validateLammpsSimulation,
  validateLandXml,
  validateMultibodyModel,
  validateOpenSeesModel,
} from "@modelscript/exchange";
import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

export type ExchangeFormatId =
  | "opensees"
  | "sap2000"
  | "staad"
  | "landxml"
  | "ags"
  | "gbxml"
  | "dwsim"
  | "gmsh-msh"
  | "gmsh-geo"
  | "vtk"
  | "vtu"
  | "sdf"
  | "mjcf"
  | "systemverilog"
  | "upf"
  | "oasis"
  | "ipxact"
  | "ibis-ami"
  | "openems"
  | "lammps-in"
  | "lammps-data"
  | "gromacs-mdp"
  | "gromacs-gro"
  | "opcua-nodeset"
  | "unknown";

export function resolveExchangeFormat(uri: string, content = ""): ExchangeFormatId {
  const low = uri.toLowerCase();
  if (low.endsWith(".s2k")) return "sap2000";
  if (low.endsWith(".std")) return "staad";
  if (low.endsWith(".landxml")) return "landxml";
  if (low.endsWith(".ags")) return "ags";
  if (low.endsWith(".gbxml")) return "gbxml";
  if (low.endsWith(".dwxmz") || low.endsWith(".dwxml")) return "dwsim";
  if (low.endsWith(".msh")) return "gmsh-msh";
  if (low.endsWith(".geo")) return "gmsh-geo";
  if (low.endsWith(".vtk")) return "vtk";
  if (low.endsWith(".vtu")) return "vtu";
  if (low.endsWith(".sdf")) return "sdf";
  if (low.endsWith(".mjcf")) return "mjcf";
  if (low.endsWith(".sv") || low.endsWith(".svh")) return "systemverilog";
  if (low.endsWith(".upf")) return "upf";
  if (low.endsWith(".oas")) return "oasis";
  if (low.endsWith(".ami")) return "ibis-ami";
  if (low.endsWith(".mdp")) return "gromacs-mdp";
  if (low.endsWith(".gro")) return "gromacs-gro";
  if (low.endsWith(".nodeset2.xml")) return "opcua-nodeset";
  if (low.endsWith(".tcl")) {
    if (/\b(BasicBuilder|uniaxialMaterial|geomTransf|elasticBeamColumn|timeSeries)\b/.test(content)) {
      return "opensees";
    }
  }
  if (low.endsWith(".in") || low.endsWith(".lmp")) return "lammps-in";
  if (low.endsWith(".data")) return "lammps-data";
  if (low.endsWith(".xml")) {
    if (content.includes("<LandXML")) return "landxml";
    if (content.includes("<gbXML")) return "gbxml";
    if (content.includes("<DWSIM_Simulation_Data")) return "dwsim";
    if (content.includes("<sdf")) return "sdf";
    if (content.includes("<mujoco")) return "mjcf";
    if (content.includes("ipxact:component")) return "ipxact";
    if (content.includes("<openEMS")) return "openems";
    if (content.includes("<UANodeSet")) return "opcua-nodeset";
  }
  return "unknown";
}

function makeDiag(message: string, severity: DiagnosticSeverity, code: string, line = 0): Diagnostic {
  return {
    range: { start: { line, character: 0 }, end: { line, character: 80 } },
    severity,
    code,
    source: "modelscript-exchange",
    message,
  };
}

export function runExchangeDiagnostics(
  uri: string,
  content: string,
): { format: ExchangeFormatId; diagnostics: Diagnostic[] } {
  const format = resolveExchangeFormat(uri, content);
  const diagnostics: Diagnostic[] = [];

  try {
    switch (format) {
      case "opensees": {
        const res = validateOpenSeesModel(parseOpenSeesTcl(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "landxml": {
        const res = validateLandXml(parseLandXml(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "ags": {
        const res = validateAgs4(parseAgs4(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "gmsh-msh": {
        const q = computeGmshQuality(parseGmshMsh(content));
        if (q.invertedElementTags.length > 0) {
          diagnostics.push(
            makeDiag(
              `Gmsh mesh has ${q.invertedElementTags.length} inverted element(s).`,
              DiagnosticSeverity.Error,
              "GMSH_INVERTED",
            ),
          );
        }
        break;
      }
      case "sdf": {
        const sdf = parseSdf(content);
        if (sdf.models[0]) {
          const res = validateMultibodyModel(sdf.models[0]);
          for (const i of res.issues) {
            diagnostics.push(
              makeDiag(
                i.message,
                i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
                i.code,
              ),
            );
          }
        }
        break;
      }
      case "mjcf": {
        const res = validateMultibodyModel(parseMjcf(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "systemverilog": {
        const diags = lintSystemVerilog(parseSystemVerilog(content));
        for (const d of diags) {
          const sev =
            d.severity === "error"
              ? DiagnosticSeverity.Error
              : d.severity === "warning"
                ? DiagnosticSeverity.Warning
                : DiagnosticSeverity.Information;
          diagnostics.push(makeDiag(d.message, sev, d.code, Math.max(0, d.line - 1)));
        }
        break;
      }
      case "upf": {
        const res = verifyUpfPowerIntent(parseUpf(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "ipxact": {
        const res = auditIpXactRegisters(parseIpXact(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "ibis-ami": {
        const res = validateIbisAmi(parseIbisAmi(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "openems": {
        const res = validateOpenEmsCfl(parseOpenEmsXml(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "lammps-in": {
        const res = validateLammpsSimulation(parseLammpsInput(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      case "lammps-data": {
        const res = validateLammpsSimulation(parseLammpsInput(""), parseLammpsData(content));
        for (const i of res.issues) {
          diagnostics.push(
            makeDiag(i.message, i.severity === "error" ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning, i.code),
          );
        }
        break;
      }
      default:
        break;
    }
  } catch (err) {
    diagnostics.push(
      makeDiag(err instanceof Error ? err.message : String(err), DiagnosticSeverity.Error, "EXCHANGE_PARSE_ERROR"),
    );
  }

  return { format, diagnostics };
}

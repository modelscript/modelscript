// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MCP tools for Civil, Mechanical, Electrical, Chemical, and SCADA Engineering:
 *   1. `civil_solve_opensees` — Parse/validate/solve OpenSees Tcl or SAP2000/STAAD models
 *   2. `civil_analyze_landxml_gbxml` — LandXML TIN/alignment/pipes + gbXML thermal envelope analysis
 *   3. `chem_solve_dwsim_and_dexpi` — DWSIM flowsheet solver & DEXPI <-> DWSIM bidirectional bridge
 *   4. `chem_validate_molecular_md` — LAMMPS, GROMACS, VASP, reaction atom balance & ThermoML
 *   5. `mech_analyze_mesh_and_multibody` — Gmsh/CGNS mesh quality + SDF/MJCF multibody validation
 *   6. `eda_verify_ic_and_pcb` — SystemVerilog lint, UPF crossing verification, IP-XACT & ODB++/IPC-2581
 *   7. `scada_map_opcua_modbus` — OPC UA Nodeset2 & Modbus register map -> Electric UNS tags
 *   8. `diagram_render_engineering_svg` — Render OpenSees frame, LandXML alignment, or UPF domain SVG
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildLandXmlAlignmentSvg, buildOpenSeesFrameSvg, buildUpfPowerDomainSvg } from "@modelscript/diagram";
import {
  auditIpXactRegisters,
  compareOdbAndIpc2581,
  importOdbFromFiles,
  lintSystemVerilog,
  parseIPC2581,
  parseIpXact,
  parseSystemVerilog,
  parseUpf,
  verifyUpfPowerIntent,
} from "@modelscript/eda";
import {
  analyzeGbXmlEnvelope,
  checkReactionAtomBalance,
  computeGmshQuality,
  dexpiToDwsimFlowsheet,
  dwsimToDexpiPlant,
  evaluateAlignmentAtStation,
  gmshToCgns,
  interpolateTinElevation,
  parseDexpiPid,
  parseDwsimXml,
  parseGbXml,
  parseGmshMsh,
  parseLammpsData,
  parseLammpsInput,
  parseLandXml,
  parseMjcf,
  parseOpenSeesTcl,
  parseSap2000S2k,
  parseSdf,
  parseStaadStd,
  safToOpenSeesModel,
  solveDwsimFlowsheet,
  solveOpenSeesStatic,
  validateLammpsSimulation,
  validateLandXml,
  validateMultibodyModel,
  validateOpenSeesModel,
} from "@modelscript/exchange";
import {
  modbusMapToUnsTags,
  nodesetToUnsTags,
  parseModbusRegisterMap,
  parseOpcUaNodeset,
  resolveBrowsePaths,
  validateOpcUaNodeset,
} from "@modelscript/scada";
import { z } from "zod";
import type { ServerContext } from "./types.js";

function jsonResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

export function registerCrossDisciplineTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "civil_solve_opensees",
    "Parse, validate, and statically solve an OpenSees Tcl, SAP2000 (.s2k), or STAAD.Pro (.std) structural model.",
    {
      format: z.enum(["opensees", "sap2000", "staad"]).default("opensees"),
      source: z.string(),
    },
    async ({ format, source }) => {
      try {
        const model =
          format === "sap2000"
            ? safToOpenSeesModel(parseSap2000S2k(source))
            : format === "staad"
              ? safToOpenSeesModel(parseStaadStd(source))
              : parseOpenSeesTcl(source);
        const validation = validateOpenSeesModel(model);
        const solution = validation.valid ? solveOpenSeesStatic(model) : null;
        return jsonResult({ validation, solution });
      } catch (err) {
        return errorResult(`civil_solve_opensees failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.tool(
    "civil_analyze_landxml_gbxml",
    "Analyze LandXML (TIN interpolation, alignment evaluation, pipe checks) or gbXML thermal building envelopes.",
    {
      landXml: z.string().optional(),
      tinPoint: z.object({ easting: z.number(), northing: z.number() }).optional(),
      alignmentStation: z.number().optional(),
      gbXml: z.string().optional(),
    },
    async ({ landXml, tinPoint, alignmentStation, gbXml }) => {
      try {
        const out: Record<string, unknown> = {};
        if (landXml) {
          const doc = parseLandXml(landXml);
          out["landXmlValidation"] = validateLandXml(doc);
          if (tinPoint && doc.surfaces[0]) {
            out["tinElevation"] = interpolateTinElevation(doc.surfaces[0], tinPoint.easting, tinPoint.northing);
          }
          if (alignmentStation !== undefined && doc.alignments[0]) {
            out["alignmentPoint"] = evaluateAlignmentAtStation(doc.alignments[0], alignmentStation);
          }
        }
        if (gbXml) {
          const gbDoc = parseGbXml(gbXml);
          out["gbXmlEnvelope"] = analyzeGbXmlEnvelope(gbDoc);
        }
        return jsonResult(out);
      } catch (err) {
        return errorResult(`civil_analyze_landxml_gbxml failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.tool(
    "chem_solve_dwsim_and_dexpi",
    "Solve a DWSIM XML flowsheet via Peng-Robinson/SRK flash or bridge bidirectionally with DEXPI P&ID XML.",
    {
      dwsimXml: z.string().optional(),
      dexpiXml: z.string().optional(),
    },
    async ({ dwsimXml, dexpiXml }) => {
      try {
        const out: Record<string, unknown> = {};
        if (dwsimXml) {
          const fs = parseDwsimXml(dwsimXml);
          out["solve"] = solveDwsimFlowsheet(fs);
          out["dexpiBridge"] = dwsimToDexpiPlant(fs);
        }
        if (dexpiXml) {
          const pid = parseDexpiPid(dexpiXml);
          out["dwsimFromDexpi"] = dexpiToDwsimFlowsheet(pid);
        }
        return jsonResult(out);
      } catch (err) {
        return errorResult(`chem_solve_dwsim_and_dexpi failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.tool(
    "chem_validate_molecular_md",
    "Validate LAMMPS input/data setups and check chemical reaction atom conservation.",
    {
      lammpsInput: z.string().optional(),
      lammpsData: z.string().optional(),
      reaction: z
        .object({
          reactants: z.array(z.string()),
          products: z.array(z.string()),
        })
        .optional(),
    },
    async ({ lammpsInput, lammpsData, reaction }) => {
      try {
        const out: Record<string, unknown> = {};
        if (lammpsInput) {
          const inp = parseLammpsInput(lammpsInput);
          const data = lammpsData ? parseLammpsData(lammpsData) : undefined;
          out["lammpsValidation"] = validateLammpsSimulation(inp, data);
        }
        if (reaction) {
          out["atomBalance"] = checkReactionAtomBalance(reaction.reactants, reaction.products);
        }
        return jsonResult(out);
      } catch (err) {
        return errorResult(`chem_validate_molecular_md failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.tool(
    "mech_analyze_mesh_and_multibody",
    "Analyze Gmsh .msh mesh quality (+ CGNS conversion) or validate SDFormat / MuJoCo MJCF multibody models.",
    {
      gmshMsh: z.string().optional(),
      sdfXml: z.string().optional(),
      mjcfXml: z.string().optional(),
    },
    async ({ gmshMsh, sdfXml, mjcfXml }) => {
      try {
        const out: Record<string, unknown> = {};
        if (gmshMsh) {
          const mesh = parseGmshMsh(gmshMsh);
          out["gmshQuality"] = computeGmshQuality(mesh);
          out["cgnsSummary"] = { zones: gmshToCgns(mesh).children.length };
        }
        if (sdfXml) {
          const sdf = parseSdf(sdfXml);
          out["sdfValidation"] = sdf.models[0] ? validateMultibodyModel(sdf.models[0]) : { valid: false };
        }
        if (mjcfXml) {
          const mjcf = parseMjcf(mjcfXml);
          out["mjcfValidation"] = validateMultibodyModel(mjcf);
        }
        return jsonResult(out);
      } catch (err) {
        return errorResult(
          `mech_analyze_mesh_and_multibody failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  server.tool(
    "eda_verify_ic_and_pcb",
    "Verify SystemVerilog RTL lints, IEEE 1801 UPF power crossings, IP-XACT registers, or ODB++/IPC-2581 parity.",
    {
      systemVerilog: z.string().optional(),
      upf: z.string().optional(),
      upfCrossings: z
        .array(z.object({ sourceDomain: z.string(), sinkDomain: z.string(), signal: z.string() }))
        .optional(),
      ipXactXml: z.string().optional(),
      odbFiles: z.record(z.string(), z.string()).optional(),
      ipc2581Xml: z.string().optional(),
    },
    async ({ systemVerilog, upf, upfCrossings, ipXactXml, odbFiles, ipc2581Xml }) => {
      try {
        const out: Record<string, unknown> = {};
        if (systemVerilog) {
          const design = parseSystemVerilog(systemVerilog);
          out["svDiagnostics"] = lintSystemVerilog(design);
        }
        if (upf) {
          const intent = parseUpf(upf);
          out["upfVerification"] = verifyUpfPowerIntent(intent, upfCrossings ?? []);
        }
        if (ipXactXml) {
          out["ipXactAudit"] = auditIpXactRegisters(parseIpXact(ipXactXml));
        }
        if (odbFiles && ipc2581Xml) {
          const odb = importOdbFromFiles(odbFiles);
          const ipc = parseIPC2581(ipc2581Xml);
          out["pcbParity"] = compareOdbAndIpc2581(odb.layout, ipc.layout);
        }
        return jsonResult(out);
      } catch (err) {
        return errorResult(`eda_verify_ic_and_pcb failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.tool(
    "scada_map_opcua_modbus",
    "Validate OPC UA Nodeset2 XML or Modbus register maps and project them to Electric UNS tags.",
    {
      opcUaNodesetXml: z.string().optional(),
      modbusMap: z.string().optional(),
    },
    async ({ opcUaNodesetXml, modbusMap }) => {
      try {
        const out: Record<string, unknown> = {};
        if (opcUaNodesetXml) {
          const ns = parseOpcUaNodeset(opcUaNodesetXml);
          out["opcUaValidation"] = validateOpcUaNodeset(ns);
          out["browsePaths"] = resolveBrowsePaths(ns);
          out["opcUaUnsTags"] = nodesetToUnsTags(ns);
        }
        if (modbusMap) {
          const map = parseModbusRegisterMap(modbusMap);
          out["modbusUnsTags"] = modbusMapToUnsTags(map);
        }
        return jsonResult(out);
      } catch (err) {
        return errorResult(`scada_map_opcua_modbus failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.tool(
    "diagram_render_engineering_svg",
    "Render standalone engineering SVGs for OpenSees frames, LandXML horizontal alignments, or UPF power domains.",
    {
      kind: z.enum(["opensees", "landxml", "upf"]),
      source: z.string(),
      crossings: z.array(z.object({ sourceDomain: z.string(), sinkDomain: z.string(), signal: z.string() })).optional(),
    },
    async ({ kind, source, crossings }) => {
      try {
        let svg = "";
        if (kind === "opensees") {
          const model = parseOpenSeesTcl(source);
          const res = validateOpenSeesModel(model).valid ? solveOpenSeesStatic(model) : undefined;
          svg = buildOpenSeesFrameSvg(model, res);
        } else if (kind === "landxml") {
          const doc = parseLandXml(source);
          if (!doc.alignments[0]) return errorResult("LandXML contains no Alignment element.");
          svg = buildLandXmlAlignmentSvg(doc.alignments[0]);
        } else {
          const intent = parseUpf(source);
          svg = buildUpfPowerDomainSvg(intent, crossings ?? []);
        }
        return jsonResult({ kind, svg });
      } catch (err) {
        return errorResult(
          `diagram_render_engineering_svg failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );
}

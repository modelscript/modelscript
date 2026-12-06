// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerBioChemTools } from "./biochem-tools.js";
import { registerCadScadTools } from "./tools/cad-scad-tools.js";
import { registerEcadTools } from "./tools/ecad-tools.js";
import { registerEmbeddedFpgaTools } from "./tools/embedded-fpga-tools.js";
import { registerFluidsWaterTools } from "./tools/fluids-water-tools.js";
import { registerHumanitiesTools } from "./tools/humanities-tools.js";
import { registerIfcTools } from "./tools/ifc-tools.js";
import { registerManufacturingTools } from "./tools/manufacturing-tools.js";
import { registerMemoryHypergraphTools } from "./tools/memory-hypergraph-tools.js";
import { registerModelicaTools } from "./tools/modelica-tools.js";
import { registerMultibodyBioComplianceTools } from "./tools/multibody-bio-compliance-tools.js";
import { registerOntologyTggRtmTools } from "./tools/ontology-tgg-rtm-tools.js";
import { registerOpenBridgeTools } from "./tools/open-bridges-tools.js";
import { registerPowerGridTools } from "./tools/power-grid-tools.js";
import { registerRlvrTools } from "./tools/rlvr-tools.js";
import { registerRos2Tools } from "./tools/ros2-tools.js";
import { registerScadaTools } from "./tools/scada-tools.js";
import { registerTelecomOpticalTools } from "./tools/telecom-optical-tools.js";
import { registerWorkspaceSynthesisTools } from "./tools/workspace-synthesis-tools.js";
import type { ServerContext } from "./types.js";

/**
 * Registers all ModelScript, Modelica, SysML v2, Ontology/OWL2, Digital Thread (TGG/RTM),
 * Closed-Loop Synthesis, Power Grid, Fluids/Water, Multibody/Bio/Compliance, ECAD,
 * Telecom/Optical, and DiskANN Memory / Relational Hypergraph MCP tools on the provided MCP server instance.
 *
 * @param server - The MCP server instance to register tools onto.
 * @param ctx - Shared mutable server context holding loaded libraries, workspace indices, and ontology state.
 */
export function registerTools(server: McpServer, ctx: ServerContext): void {
  registerModelicaTools(server, ctx);
  registerOntologyTggRtmTools(server, ctx);
  registerWorkspaceSynthesisTools(server, ctx);
  registerPowerGridTools(server, ctx);
  registerFluidsWaterTools(server, ctx);
  registerMultibodyBioComplianceTools(server, ctx);
  registerEcadTools(server, ctx);
  registerTelecomOpticalTools(server, ctx);
  registerMemoryHypergraphTools(server, ctx);
  registerRlvrTools(server, ctx);
  registerScadaTools(server, ctx);
  registerCadScadTools(server, ctx);
  registerRos2Tools(server, ctx);
  registerEmbeddedFpgaTools(server, ctx);
  registerOpenBridgeTools(server, ctx);
  registerManufacturingTools(server, ctx);
  registerIfcTools(server, ctx);
  registerBioChemTools(server, ctx);
  registerHumanitiesTools(server, ctx);
}

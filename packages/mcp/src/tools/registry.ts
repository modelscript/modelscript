// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isProfileEnabled, type McpToolsetProfile } from "../profiles.js";
import type { ServerContext } from "../types.js";
import { registerAdvancedAlgorithmTools } from "./advanced-algorithm-tools.js";
import { registerAlmTools } from "./alm-tools.js";
import { registerBioChemTools } from "./biochem-tools.js";
import { registerCadScadTools } from "./cad-scad-tools.js";
import { registerCanvasTools } from "./canvas-tools.js";
import { registerCrossDisciplineTools } from "./cross-discipline-tools.js";
import { registerEcadDfmTools } from "./ecad-dfm-tools.js";
import { registerEcadTools } from "./ecad-tools.js";
import { registerEmbeddedFpgaTools } from "./embedded-fpga-tools.js";
import { registerFluidsWaterTools } from "./fluids-water-tools.js";
import { registerHumanitiesTools } from "./humanities-tools.js";
import { registerIfcTools } from "./ifc-tools.js";
import { registerMagicDrawTools } from "./magicdraw-tools.js";
import { registerManufacturingTools } from "./manufacturing-tools.js";
import { registerMemoryHypergraphTools } from "./memory-hypergraph-tools.js";
import { registerModelicaTools } from "./modelica-tools.js";
import { registerMultibodyBioComplianceTools } from "./multibody-bio-compliance-tools.js";
import { registerOntologyTggRtmTools } from "./ontology-tgg-rtm-tools.js";
import { registerOpenBridgeTools } from "./open-bridges-tools.js";
import { registerPowerGridTools } from "./power-grid-tools.js";
import { registerReservoirTools } from "./reservoir-tools.js";
import { registerRlvrTools } from "./rlvr-tools.js";
import { registerRos2Tools } from "./ros2-tools.js";
import { registerScadaTools } from "./scada-tools.js";
import { registerSysmlVerificationTools } from "./sysml-verification-tools.js";
import { registerTelecomOpticalTools } from "./telecom-optical-tools.js";
import { registerUqTools } from "./uq-tools.js";
import { registerWorkspaceSynthesisTools } from "./workspace-synthesis-tools.js";

/**
 * Declarative entry describing a domain MCP tool module and the toolset profiles that enable it.
 */
export interface McpToolModuleEntry {
  id: string;
  profiles: readonly McpToolsetProfile[];
  register: (server: McpServer, ctx: ServerContext) => void;
}

/**
 * Declarative registry of all MCP domain tool modules and their associated toolset profiles.
 */
export const MCP_TOOL_MODULES: ReadonlyArray<McpToolModuleEntry> = [
  { id: "modelica", profiles: ["modelica", "systems"], register: registerModelicaTools },
  { id: "workspace-synthesis", profiles: ["modelica", "systems"], register: registerWorkspaceSynthesisTools },
  { id: "open-bridges", profiles: ["modelica", "systems"], register: registerOpenBridgeTools },
  { id: "memory-hypergraph", profiles: ["modelica", "systems"], register: registerMemoryHypergraphTools },
  { id: "ontology-tgg-rtm", profiles: ["formal", "systems"], register: registerOntologyTggRtmTools },
  { id: "power-grid", profiles: ["grid"], register: registerPowerGridTools },
  { id: "scada", profiles: ["grid"], register: registerScadaTools },
  { id: "fluids-water", profiles: ["fluids"], register: registerFluidsWaterTools },
  { id: "reservoir", profiles: ["fluids"], register: registerReservoirTools },
  { id: "biochem", profiles: ["fluids"], register: registerBioChemTools },
  { id: "ros2", profiles: ["robotics"], register: registerRos2Tools },
  { id: "multibody-bio-compliance", profiles: ["robotics"], register: registerMultibodyBioComplianceTools },
  { id: "ecad", profiles: ["ecad"], register: registerEcadTools },
  { id: "ecad-dfm", profiles: ["ecad"], register: registerEcadDfmTools },
  { id: "embedded-fpga", profiles: ["ecad", "formal"], register: registerEmbeddedFpgaTools },
  { id: "cad-scad", profiles: ["cad"], register: registerCadScadTools },
  { id: "manufacturing", profiles: ["cad"], register: registerManufacturingTools },
  { id: "ifc", profiles: ["cad"], register: registerIfcTools },
  { id: "rlvr", profiles: ["rlvr"], register: registerRlvrTools },
  { id: "telecom-optical", profiles: ["systems"], register: registerTelecomOpticalTools },
  { id: "humanities", profiles: ["systems"], register: registerHumanitiesTools },
  { id: "alm", profiles: ["systems"], register: registerAlmTools },
  { id: "canvas", profiles: ["systems"], register: registerCanvasTools },
  { id: "magicdraw", profiles: ["systems"], register: registerMagicDrawTools },
  { id: "cross-discipline", profiles: ["systems"], register: registerCrossDisciplineTools },
  { id: "uq", profiles: ["formal", "systems"], register: registerUqTools },
  { id: "advanced-algorithm", profiles: ["formal", "systems"], register: registerAdvancedAlgorithmTools },
  { id: "sysml-verification", profiles: ["formal", "systems"], register: registerSysmlVerificationTools },
];

/**
 * Registers all {@link MCP_TOOL_MODULES} enabled for `profiles`.
 *
 * When `"core"` is active without `"all"`, all modules are invoked so that
 * `factory.ts`'s `CORE_MCP_TOOLS` filter can capture every core tool across domains.
 */
export function registerProfiledToolModules(
  server: McpServer,
  ctx: ServerContext,
  profiles?: Set<McpToolsetProfile> | undefined,
): void {
  const effectiveProfiles = profiles?.has("core") && !profiles.has("all") ? undefined : profiles;
  for (const mod of MCP_TOOL_MODULES) {
    if (isProfileEnabled(effectiveProfiles, ...mod.profiles)) {
      mod.register(server, ctx);
    }
  }
}

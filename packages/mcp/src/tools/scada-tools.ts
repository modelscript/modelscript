// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  compileElectricScada,
  ElectricSafetyShield,
  ElectricZonotopeCopilot,
  evaluateFastWhatIfSurrogate,
  type ElectricTopologyModel,
  type SupervisoryCommand,
  type SupervisoryCommandKind,
  type SwitchingOrderStep,
} from "@modelscript/scada";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage } from "./shared.js";

/**
 * Registers Dual-Mode Electric Verified Cognitive SCADA MCP tools.
 */
export function registerScadaTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "scada_compile_electric",
    "Zero-Touch Auto-SCADA Compiler: compiles IEC 61850 SCL, DNP3, PSS/E .raw, CGMES, or structured topology into persistent ISA-95 Electric UNS tags, OPC UA NodeSet2, Ignition UDTs, and an ISA-101 SLD SVG.",
    {
      substationName: z.string().optional().describe("Substation identifier"),
      balancingAuthority: z.string().optional().describe("Balancing authority (default: ERCOT)"),
      sclXml: z.string().optional().describe("IEC 61850 .scd/.cid XML content"),
      dnp3Source: z.string().optional().describe("IEEE 1815 DNP3 profile XML/JSON content"),
      psseRaw: z.string().optional().describe("PSS/E .raw network case content"),
      cgmesXml: z.string().optional().describe("CIM/CGMES RDF/XML content"),
      gridModelJson: z.string().optional().describe("Optional JSON-serialized ElectricTopologyModel"),
    },
    withSandbox("scada_compile_electric", async (args) => {
      try {
        const gridModel = args.gridModelJson ? (JSON.parse(args.gridModelJson) as ElectricTopologyModel) : undefined;
        const out = compileElectricScada({
          substationName: args.substationName,
          balancingAuthority: args.balancingAuthority,
          sclXml: args.sclXml,
          dnp3Source: args.dnp3Source,
          psseRaw: args.psseRaw,
          cgmesXml: args.cgmesXml,
          gridModel,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  substationName: out.substationName,
                  tagCount: out.tags.length,
                  daeBindingCount: out.daeBindings.length,
                  topology: out.topology,
                  diagnostics: out.diagnostics,
                  sldSvgPreview: out.sld.svg.slice(0, 2000),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `scada_compile_electric error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "scada_verify_command",
    "Runs the 4-stage Formal Supervisory Safety Shield (FDI check, substation interlock prover, PowerGridTheoryOracle + AC/N-1 contingency + CBF safe projection, Ed25519 SBO token).",
    {
      gridModelJson: z.string().describe("JSON-serialized ElectricTopologyModel"),
      targetDeviceId: z.string().describe("Target breaker, disconnector, or generator ID"),
      kind: z
        .enum([
          "BREAKER_OPEN",
          "BREAKER_CLOSE",
          "DISCONNECTOR_OPEN",
          "DISCONNECTOR_CLOSE",
          "TAP_STEP",
          "SETPOINT_P_MW",
          "SETPOINT_Q_MVAR",
        ])
        .describe("Supervisory command kind"),
      value: z.union([z.number(), z.boolean()]).describe("Target boolean state or numeric setpoint"),
      operatorId: z.string().optional().describe("Requesting operator or agent ID"),
      useFullAcPowerFlow: z.boolean().optional().describe("Run full AC Newton-Raphson power flow (default: true)"),
    },
    withSandbox("scada_verify_command", async (args) => {
      try {
        const topo = JSON.parse(args.gridModelJson) as ElectricTopologyModel;
        const shield = new ElectricSafetyShield({
          useFullAcPowerFlow: args.useFullAcPowerFlow ?? true,
        });
        const cmd: SupervisoryCommand = {
          commandId: `MCP-${Date.now()}`,
          kind: args.kind as SupervisoryCommandKind,
          targetDeviceId: args.targetDeviceId,
          value: args.value,
          operatorId: args.operatorId ?? "mcp-agent",
          requestedAtMs: Date.now(),
          source: "COPILOT",
        };
        const verdict = shield.verifyCommand(cmd, topo);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(verdict, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `scada_verify_command error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "scada_draft_switching_card",
    "Runs sandboxed twin rollout pre-verification across a multi-step substation switching sequence and returns a PreVerifiedSwitchingCard with citations and per-step Ed25519 Safety Shield verdicts.",
    {
      goal: z.string().describe("Operational goal (e.g., 'Isolate Bus2 for maintenance')"),
      gridModelJson: z.string().describe("JSON-serialized ElectricTopologyModel"),
      stepsJson: z.string().describe("JSON-serialized SwitchingOrderStep[]"),
    },
    withSandbox("scada_draft_switching_card", async (args) => {
      try {
        const topo = JSON.parse(args.gridModelJson) as ElectricTopologyModel;
        const steps = JSON.parse(args.stepsJson) as SwitchingOrderStep[];
        const shield = new ElectricSafetyShield({ useFullAcPowerFlow: true });
        const copilot = new ElectricZonotopeCopilot();
        const card = copilot.draftVerifiedSwitchingCard(args.goal, steps, topo, shield);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(card, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `scada_draft_switching_card error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "scada_what_if_surrogate",
    "Evaluates a sub-millisecond what-if generator/BESS setpoint delta with bus voltage uncertainty envelopes and branch thermal loadings.",
    {
      gridModelJson: z.string().describe("JSON-serialized ElectricTopologyModel"),
      genId: z.string().describe("Generator or BESS ID"),
      deltaPMw: z.number().describe("Active power delta in MW"),
      horizonSteps: z.number().int().min(1).max(24).optional().describe("Forecast steps (default: 6)"),
    },
    withSandbox("scada_what_if_surrogate", async (args) => {
      try {
        const topo = JSON.parse(args.gridModelJson) as ElectricTopologyModel;
        const res = evaluateFastWhatIfSurrogate(topo, args.genId, args.deltaPMw, args.horizonSteps ?? 6);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `scada_what_if_surrogate error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}

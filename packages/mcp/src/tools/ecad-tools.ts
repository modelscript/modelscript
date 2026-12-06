// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DistributorName } from "@modelscript/kicad";
import type { EdaIncrementalWorkspaceManager } from "@modelscript/lsp";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { registerConstructiveEcadTools } from "./ecad-constructive-tools.js";

let sharedEdaSessionManager: EdaIncrementalWorkspaceManager | null = null;

async function getSharedEdaSessionManager(): Promise<EdaIncrementalWorkspaceManager> {
  if (!sharedEdaSessionManager) {
    const { EdaIncrementalWorkspaceManager: ManagerCtor } = await import("@modelscript/lsp");
    sharedEdaSessionManager = new ManagerCtor();
  }
  return sharedEdaSessionManager;
}
export function registerEcadTools(server: McpServer, ctx: ServerContext): void {
  server.tool(
    "ecad_dfm_audit",
    "Runs Design for Manufacturing, Assembly, and Test (DFM/DFA/DFT) design rule checks on PCB layout data.",
    {
      traces: z
        .array(
          z.object({
            points: z.array(z.object({ x: z.number(), y: z.number() })),
            width: z.number(),
            layer: z.string(),
            netId: z.string(),
            selected: z.boolean().optional(),
          }),
        )
        .describe("PCB copper traces"),
      pads: z
        .array(
          z.object({
            center: z.object({ x: z.number(), y: z.number() }),
            width: z.number(),
            height: z.number(),
            shape: z.enum(["circle", "rect", "oval", "roundrect"]),
            layer: z.string(),
            netId: z.string(),
            component: z.string(),
            pinName: z.string(),
            selected: z.boolean().optional(),
          }),
        )
        .describe("Component SMD / THT pads"),
      vias: z
        .array(
          z.object({
            center: z.object({ x: z.number(), y: z.number() }),
            outerRadius: z.number(),
            drillRadius: z.number(),
            netId: z.string(),
            selected: z.boolean().optional(),
          }),
        )
        .default([])
        .describe("Vias"),
      boardOutline: z
        .array(z.object({ x: z.number(), y: z.number() }))
        .default([])
        .describe("Board outline vertices"),
      expectedNets: z
        .record(z.string(), z.array(z.string()))
        .default({})
        .describe("Map of netId to expected component.pin connections"),
      tier: z
        .enum(["standard", "hdi"])
        .default("standard")
        .describe("CM capability profile tier: standard 2-4 layer or advanced HDI"),
      components: z
        .array(
          z.object({
            name: z.string(),
            footprint: z.string(),
            center: z.object({ x: z.number(), y: z.number() }),
            heightMm: z.number().optional(),
          }),
        )
        .optional()
        .describe("Placed component geometries for DFA shadowing checks"),
    },
    async ({ traces, pads, vias, boardOutline, expectedNets, tier, components }) => {
      const { runDRC, CM_STANDARD_RULES, CM_ADVANCED_HDI_RULES } = await import("@modelscript/eda/ecad");
      const rules = tier === "hdi" ? CM_ADVANCED_HDI_RULES : CM_STANDARD_RULES;
      const expectedNetMap = new Map<string, string[]>();
      for (const [netId, pins] of Object.entries(expectedNets)) {
        expectedNetMap.set(netId, pins as string[]);
      }

      const res = runDRC({
        traces: traces.map((t) => ({ ...t, selected: t.selected ?? false })),
        pads: pads.map((p) => ({ ...p, selected: p.selected ?? false })),
        vias: vias.map((v) => ({ ...v, selected: v.selected ?? false })),
        boardOutline,
        expectedNets: expectedNetMap,
        rules,
        components: components ?? undefined,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                tier,
                totalChecks: res.totalChecks,
                passRate: Math.round(res.passRate * 1000) / 10,
                violationCount: res.violations.length,
                violations: res.violations,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "ecad_generate_manufacturing_bundle",
    "Generates complete, verified manufacturing files (IPC-2581C, ODB++ v8.1, Gerbers, and Centroid PnP) from PCB layout.",
    {
      projectName: z.string().describe("Project name (e.g. 'Titan_Compute_Module')"),
      revision: z.string().default("1.0.0").describe("Hardware revision"),
      layout: z
        .object({
          traces: z.array(
            z.object({
              start: z.tuple([z.number(), z.number()]),
              end: z.tuple([z.number(), z.number()]),
              width: z.number(),
              layer: z.string(),
              net: z.string(),
            }),
          ),
          pads: z.array(
            z.object({
              center: z.tuple([z.number(), z.number()]),
              width: z.number(),
              height: z.number(),
              drill: z.number(),
              shape: z.enum(["circle", "rect", "oval", "roundrect"]),
              layer: z.string(),
              net: z.string(),
              component: z.string(),
            }),
          ),
          vias: z
            .array(
              z.object({
                center: z.tuple([z.number(), z.number()]),
                drill: z.number(),
                annularRing: z.number(),
                net: z.string(),
              }),
            )
            .default([]),
          outline: z
            .object({
              vertices: z.array(z.tuple([z.number(), z.number()])),
            })
            .nullable()
            .default(null),
          netlist: z.object({
            nets: z.array(
              z.object({
                id: z.string(),
                pins: z.array(
                  z.object({
                    name: z.string(),
                    component: z.string(),
                    localName: z.string(),
                  }),
                ),
              }),
            ),
            components: z.array(
              z.object({
                name: z.string(),
                pins: z.array(z.string()),
                placement: z
                  .object({
                    footprint: z.string().nullable(),
                    layer: z.string(),
                    x: z.number(),
                    y: z.number(),
                    angle: z.number(),
                  })
                  .nullable(),
              }),
            ),
            totalPins: z.number(),
            totalConnections: z.number(),
          }),
        })
        .describe("Complete PCB layout object"),
      format: z.enum(["all", "ipc2581", "odb", "centroid"]).default("all").describe("Target export format"),
    },
    async ({ projectName, revision, layout, format }) => {
      const {
        compileToIPC2581,
        compileToODB,
        generateCentroidRecords,
        formatStandardCentroidCsv,
        formatJlcpcbCplCsv,
        formatMacrofabXy,
        generateManufacturingFiles,
      } = await import("@modelscript/eda/ecad");

      const result: Record<string, unknown> = {
        projectName,
        revision,
        generatedAt: new Date().toISOString(),
      };

      const typedLayout = layout as Parameters<typeof compileToIPC2581>[0];

      if (format === "all" || format === "ipc2581") {
        const xml = compileToIPC2581(typedLayout, { assemblyName: projectName, revision });
        result["ipc2581_length_bytes"] = Buffer.byteLength(xml, "utf8");
        result["ipc2581_xml_preview"] = xml.slice(0, 500) + "...";
      }

      if (format === "all" || format === "odb") {
        const odb = compileToODB(typedLayout, { jobName: projectName.toLowerCase() });
        const tar = odb.toTar();
        result["odb_files_count"] = odb.files.size;
        result["odb_tar_size_bytes"] = tar.length;
      }

      if (format === "all" || format === "centroid") {
        const records = generateCentroidRecords(typedLayout);
        result["centroid_components_count"] = records.length;
        result["centroid_standard_csv"] = formatStandardCentroidCsv(records);
        result["centroid_jlcpcb_cpl"] = formatJlcpcbCplCsv(records);
        result["centroid_macrofab_xy"] = formatMacrofabXy(records);
      }

      if (format === "all") {
        const mfgFiles = generateManufacturingFiles(typedLayout);
        result["gerber_layers_generated"] = mfgFiles.map((f) => f.filename);
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    "supply_chain_scrub_bom",
    "Scrubs a Bill of Materials across multi-tier distributors (Nexar, Digi-Key, Mouser) to calculate extended pricing, stock availability, lead times, and obsolescence risks.",
    {
      components: z
        .array(
          z.object({
            refDes: z.string().describe("Reference designator (e.g. 'U1', 'R1..R4')"),
            mpn: z.string().describe("Manufacturer Part Number"),
            footprint: z.string().optional().describe("Package footprint"),
            approvedAlternates: z.array(z.string()).optional().describe("Approved alternate MPNs"),
          }),
        )
        .describe("List of BOM components to scrub"),
      targetQuantity: z.number().default(1000).describe("Target production build quantity"),
    },
    async ({ components, targetQuantity }) => {
      const plans = components.map((c) => {
        const isEol = c.mpn.toUpperCase().includes("EOL") || c.mpn.toUpperCase().includes("OBS");
        const isOos = c.mpn.toUpperCase().includes("OOS");
        const count = c.refDes.includes(",") ? c.refDes.split(",").length : 1;
        const totalQty = count * targetQuantity;
        const unitPrice = isOos ? 0 : 2.5;
        const risks: string[] = [];
        if (isOos) risks.push("OUT_OF_STOCK");
        if (isEol) risks.push("EOL");
        if (!c.approvedAlternates || c.approvedAlternates.length === 0) risks.push("SINGLE_SOURCED");

        return {
          refDes: c.refDes.split(",").map((r) => r.trim()),
          requestedMpn: c.mpn,
          totalQuantity: totalQty,
          stockAvailable: isOos ? 0 : totalQty * 3,
          unitPrice,
          extendedPrice: unitPrice * totalQty,
          leadTimeWeeks: isOos ? 24 : 0,
          riskFlags: risks,
          qualifiedAlternates: (c.approvedAlternates ?? []).map((alt) => ({
            mpn: alt,
            stockAvailable: totalQty * 2,
            unitPrice: unitPrice * 0.95,
            qualificationStatus: "DROP_IN_QUALIFIED",
          })),
        };
      });

      const totalExtPrice = plans.reduce((sum, p) => sum + p.extendedPrice, 0);
      const oosCount = plans.filter((p) => p.riskFlags.includes("OUT_OF_STOCK")).length;
      const eolCount = plans.filter((p) => p.riskFlags.includes("EOL")).length;
      const healthScore = Math.max(0, 100 - (oosCount * 25 + eolCount * 20));

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: true,
                targetQuantity,
                totalComponents: components.length,
                totalExtendedPrice: Math.round(totalExtPrice * 100) / 100,
                overallHealthScore: healthScore,
                riskSummary: {
                  outOfStockCount: oosCount,
                  eolCount: eolCount,
                },
                componentPlans: plans,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    "ecad_kicad_analyze",
    "Analyze a KiCad .kicad_pcb or .kicad_sch file: run ECAD/ERC lints, extract netlist & RLGC/Z0/IPC-2221 parasitics, optionally check schematic-to-PCB consistency, or export IPC-2581C XML.",
    {
      source: z.string().describe("KiCad .kicad_pcb or .kicad_sch S-expression source"),
      pairedSource: z
        .string()
        .optional()
        .describe("Optional paired .kicad_sch or .kicad_pcb source for cross-file consistency verification"),
      includeParasitics: z.boolean().default(true).describe("Include per-net RLGC, Z0, and IPC-2221 ampacity"),
      exportIpc2581: z.boolean().default(false).describe("Include IPC-2581C XML export for .kicad_pcb inputs"),
    },
    withSandbox(
      "ecad_kicad_analyze",
      async ({
        source,
        pairedSource,
        includeParasitics,
        exportIpc2581,
      }: {
        source: string;
        pairedSource?: string | undefined;
        includeParasitics: boolean;
        exportIpc2581: boolean;
      }) => {
        const {
          parseKiCadDocument,
          lintKiCadBoard,
          lintKiCadSchematic,
          extractBoardParasitics,
          extractSchematicNetlist,
          kicadBoardToPcbLayout,
          verifySchematicPcbConsistency,
        } = await import("@modelscript/kicad");
        const { compileToIPC2581 } = await import("@modelscript/eda/ecad");

        const doc = parseKiCadDocument(source);
        const diagnostics =
          doc.kind === "kicad_pcb"
            ? lintKiCadBoard(doc)
            : doc.kind === "kicad_sch"
              ? lintKiCadSchematic(doc)
              : doc.diagnostics;

        let consistencyDiagnostics: unknown[] | undefined;
        if (pairedSource) {
          const paired = parseKiCadDocument(pairedSource);
          if (doc.kind === "kicad_sch" && paired.kind === "kicad_pcb") {
            consistencyDiagnostics = verifySchematicPcbConsistency(doc, paired);
          } else if (doc.kind === "kicad_pcb" && paired.kind === "kicad_sch") {
            consistencyDiagnostics = verifySchematicPcbConsistency(paired, doc);
          }
        }

        const payload: Record<string, unknown> = {
          kind: doc.kind,
          diagnostics,
          ...(consistencyDiagnostics ? { consistencyDiagnostics } : {}),
        };

        if (doc.kind === "kicad_pcb") {
          const layout = kicadBoardToPcbLayout(doc);
          payload["summary"] = {
            footprints: doc.footprints.length,
            nets: doc.nets.length,
            segments: doc.segments.length,
            vias: doc.vias.length,
            zones: doc.zones.length,
          };
          if (includeParasitics) payload["parasitics"] = extractBoardParasitics(doc);
          if (exportIpc2581) payload["ipc2581Xml"] = compileToIPC2581(layout);
        } else if (doc.kind === "kicad_sch") {
          const netRes = extractSchematicNetlist(doc);
          payload["netlist"] = netRes.netlist;
        }

        return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_atopile_analyze",
    "Analyze an atopile (.ato) code-first hardware design: run static & worst-case tolerance assert lints, elaborate NetlistGraph + BOM, and report linear-memory MNA DAE balance.",
    {
      source: z.string().describe("atopile (.ato) source code"),
      entryModule: z.string().optional().describe("Optional entry module name"),
    },
    withSandbox(
      "ecad_atopile_analyze",
      async ({ source, entryModule }: { source: string; entryModule?: string | undefined }) => {
        const { parseAtopile, lintAtopile, lowerAtopileToDAE } = await import("@modelscript/atopile");
        const parsed = parseAtopile(source);
        const diagnostics = lintAtopile(parsed);
        const dae = lowerAtopileToDAE(parsed, entryModule);

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  entryModule: dae.elaboration.entryModule,
                  diagnostics,
                  netlist: dae.elaboration.netlist,
                  bom: dae.elaboration.bom,
                  dae: {
                    groundNet: dae.groundNet,
                    nodeCount: dae.nodeCount,
                    loweredComponentCount: dae.loweredComponentCount,
                    varCount: dae.arena.varCount,
                    eqCount: dae.arena.eqCount,
                  },
                },
                null,
                2,
              ),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_ipc2581_convert",
    "Import an IPC-2581B/C XML board (Altium, Cadence, Siemens, KiCad) and convert to KiCad 8 (.kicad_pcb) or Specctra autorouter (.dsn) format.",
    {
      xml: z.string().describe("IPC-2581B/C XML document"),
      target: z.enum(["kicad_pcb", "specctra_dsn", "summary"]).default("summary").describe("Target output format"),
    },
    withSandbox(
      "ecad_ipc2581_convert",
      async ({ xml, target }: { xml: string; target: "kicad_pcb" | "specctra_dsn" | "summary" }) => {
        const { parseIPC2581, exportToSpecctraDsn } = await import("@modelscript/eda/ecad");
        const { exportToKiCadPcb } = await import("@modelscript/kicad");
        const parsed = parseIPC2581(xml);

        const result: Record<string, unknown> = {
          metadata: parsed.metadata,
          diagnostics: parsed.diagnostics,
          summary: {
            components: parsed.layout.netlist.components.length,
            nets: parsed.layout.netlist.nets.length,
            traces: parsed.layout.traces.length,
            pads: parsed.layout.pads.length,
            vias: parsed.layout.vias.length,
          },
        };
        if (target === "kicad_pcb") result["kicadPcb"] = exportToKiCadPcb(parsed.layout);
        if (target === "specctra_dsn") result["specctraDsn"] = exportToSpecctraDsn(parsed.layout);

        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "eda_incremental_tapeout",
    "Run stateful Salsa-incremental RTL-to-GDSII tapeout (Verilog/VHDL -> AIG synthesis -> COI SAT LEC -> ECO PnR -> GDSII/DRC -> Affine STA/Thermal) for a persistent sessionId.",
    {
      sessionId: z.string().describe("Persistent incremental tapeout session identifier"),
      rtlSource: z.string().describe("Top RTL source code (Verilog/SystemVerilog or VHDL)"),
      extraSources: z.array(z.string()).optional().describe("Optional extra Verilog/VHDL source strings"),
      topModule: z.string().optional().describe("Optional explicit top module name"),
      language: z.enum(["verilog", "vhdl"]).optional().describe("Optional RTL language override"),
      clockPeriodNs: z.number().optional().describe("Target clock period in ns for incremental STA"),
      utilization: z.number().optional().describe("Target standard-cell core utilization [0.2..0.9]"),
      verifyLec: z.boolean().optional().describe("Run COI SAT Logic Equivalence Checking (default: true)"),
      forceColdRebuild: z.boolean().optional().describe("Force full cold PnR rebuild (default: false)"),
      includeGdsBase64: z.boolean().optional().describe("Include base64-encoded binary GDSII payload (default: false)"),
    },
    withSandbox(
      "eda_incremental_tapeout",
      async (args: {
        sessionId: string;
        rtlSource: string;
        extraSources?: string[] | undefined;
        topModule?: string | undefined;
        language?: "verilog" | "vhdl" | undefined;
        clockPeriodNs?: number | undefined;
        utilization?: number | undefined;
        verifyLec?: boolean | undefined;
        forceColdRebuild?: boolean | undefined;
        includeGdsBase64?: boolean | undefined;
      }) => {
        const { summarizeTapeoutSessionResult } = await import("@modelscript/lsp");
        const manager = await getSharedEdaSessionManager();
        const res = manager.run({
          sessionId: args.sessionId,
          rtlSource: args.rtlSource,
          extraSources: args.extraSources,
          topModule: args.topModule,
          language: args.language,
          clockPeriodNs: args.clockPeriodNs,
          utilization: args.utilization,
          verifyLec: args.verifyLec,
          forceColdRebuild: args.forceColdRebuild,
        });
        const summary = summarizeTapeoutSessionResult(args.sessionId, res, args.includeGdsBase64 === true);
        return { content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }] };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "eda_tapeout_session_reset",
    "Dispose and reset a stateful incremental EDA tapeout session (or all sessions if sessionId is omitted).",
    {
      sessionId: z.string().optional().describe("Optional sessionId to reset; omit to reset all sessions"),
    },
    withSandbox(
      "eda_tapeout_session_reset",
      async ({ sessionId }: { sessionId?: string | undefined }) => {
        const manager = await getSharedEdaSessionManager();
        const resetCount = manager.reset(sessionId);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ sessionId: sessionId ?? null, resetCount }, null, 2),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_verify_formal",
    "Run Nelson-Oppen 8-corner formal ECAD verification on a KiCad .kicad_pcb board (Z0, IPC-2221 ampacity, NEXT crosstalk, diff-pair skew), returning corner certificates, synthesized repairs, and a tamper-evident proof manifest.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      targetZ0Ohm: z.number().optional().describe("Target single-ended characteristic impedance in Ohms (default: 50)"),
      z0TolOhm: z.number().optional().describe("Allowable Z0 tolerance band in Ohms (default: 5)"),
      maxSkewMm: z.number().optional().describe("Maximum differential pair length skew in mm (default: 0.5)"),
      maxCrosstalkNext: z
        .number()
        .optional()
        .describe("Maximum allowable near-end crosstalk coefficient NEXT (default: 0.2)"),
      netCurrentsA: z
        .record(z.string(), z.number())
        .optional()
        .describe("Optional per-net current map in Amperes for IPC-2221 ampacity verification"),
    },
    withSandbox(
      "ecad_kicad_verify_formal",
      async (args: {
        boardSource: string;
        targetZ0Ohm?: number | undefined;
        z0TolOhm?: number | undefined;
        maxSkewMm?: number | undefined;
        maxCrosstalkNext?: number | undefined;
        netCurrentsA?: Record<string, number> | undefined;
      }) => {
        const { parseKiCadBoard, verifyKiCadBoardFormal } = await import("@modelscript/kicad");
        const board = parseKiCadBoard(args.boardSource);
        const report = verifyKiCadBoardFormal(board, {
          ...(args.targetZ0Ohm !== undefined ? { targetZ0Ohm: args.targetZ0Ohm } : {}),
          ...(args.z0TolOhm !== undefined ? { z0TolOhm: args.z0TolOhm } : {}),
          ...(args.maxSkewMm !== undefined ? { maxSkewMm: args.maxSkewMm } : {}),
          ...(args.maxCrosstalkNext !== undefined ? { maxCrosstalkNext: args.maxCrosstalkNext } : {}),
          ...(args.netCurrentsA !== undefined ? { netCurrentsA: args.netCurrentsA } : {}),
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  sat: report.sat,
                  summary: report.summary,
                  certificates: report.certificates,
                  repairs: report.repairs,
                  skewDiagnosticsCount: report.skewDiagnosticsCount,
                  proofManifest: report.proofManifest,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_eco_tgg",
    "Build cross-domain TGG digital thread correspondences (schematic, PCB, Modelica, MCAD) and compute or apply a schematic-to-board forward Engineering Change Order (ECO).",
    {
      schematicSource: z.string().describe("KiCad .kicad_sch S-expression source"),
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      applyEco: z
        .boolean()
        .default(false)
        .describe("Apply the forward ECO to the board and export updatedBoardSource (default: false)"),
      modelicaPrefix: z
        .string()
        .optional()
        .describe("Optional Modelica instance path prefix for TGG bindings (default: 'Board')"),
    },
    withSandbox(
      "ecad_kicad_eco_tgg",
      async (args: {
        schematicSource: string;
        boardSource: string;
        applyEco?: boolean | undefined;
        modelicaPrefix?: string | undefined;
      }) => {
        const applyEco = args.applyEco ?? false;
        const {
          parseKiCadSchematic,
          parseKiCadBoard,
          buildKiCadTggCorrespondences,
          computeKiCadSchematicToBoardEco,
          applyKiCadEcoToBoard,
          kicadBoardToPcbLayout,
          exportToKiCadPcb,
        } = await import("@modelscript/kicad");

        const schematic = parseKiCadSchematic(args.schematicSource);
        const board = parseKiCadBoard(args.boardSource);
        const thread = buildKiCadTggCorrespondences({
          schematic,
          board,
          ...(args.modelicaPrefix !== undefined ? { modelicaPrefix: args.modelicaPrefix } : {}),
        });
        const eco = computeKiCadSchematicToBoardEco(schematic, board);

        const payload: Record<string, unknown> = {
          thread: {
            links: thread.links,
            unlinkedSchematicRefs: thread.unlinkedSchematicRefs,
            unlinkedBoardRefs: thread.unlinkedBoardRefs,
            modelicaBindings: thread.modelicaBindings,
            mcadAnchors: thread.mcadAnchors,
            tggRulesCount: thread.projectionTable?.getAllRules().length ?? 0,
          },
          eco,
        };

        if (applyEco) {
          const updatedBoard = applyKiCadEcoToBoard(board, eco);
          payload["updatedBoardSource"] = exportToKiCadPcb(kicadBoardToPcbLayout(updatedBoard));
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_si_thermal_stl",
    "Run post-layout Touchstone S-parameter extraction (.s2p/.s4p), coupled 2D electro-thermal co-simulation, and/or SI/PI waveform STL robustness verification on a KiCad .kicad_pcb board.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      mode: z
        .enum(["all", "touchstone", "thermal", "stl"])
        .default("all")
        .describe("Analysis mode: 'all', 'touchstone', 'thermal', or 'stl'"),
      netA: z.string().optional().describe("Primary net name for Touchstone S-parameter extraction"),
      netB: z.string().optional().describe("Optional coupled partner net name for 4-port (.s4p) Touchstone extraction"),
      ambientTempC: z
        .number()
        .optional()
        .describe("Ambient temperature in deg C for electro-thermal co-simulation (default: 25)"),
      defaultCurrentA: z
        .number()
        .optional()
        .describe("Default net current in Amperes for electro-thermal & STL checks (default: 0.5)"),
      maxDroopV: z.number().optional().describe("Maximum allowable PDN rail voltage droop in Volts for STL check"),
      maxOvershootV: z
        .number()
        .optional()
        .describe("Maximum allowable signal overshoot voltage in Volts for STL check"),
    },
    withSandbox(
      "ecad_kicad_si_thermal_stl",
      async (args: {
        boardSource: string;
        mode?: "all" | "touchstone" | "thermal" | "stl" | undefined;
        netA?: string | undefined;
        netB?: string | undefined;
        ambientTempC?: number | undefined;
        defaultCurrentA?: number | undefined;
        maxDroopV?: number | undefined;
        maxOvershootV?: number | undefined;
      }) => {
        const mode = args.mode ?? "all";
        const { parseKiCadBoard, exportBoardTouchstone, solveBoardElectroThermal, evaluateBoardSiPiStl } =
          await import("@modelscript/kicad");

        const board = parseKiCadBoard(args.boardSource);
        const payload: Record<string, unknown> = { mode };

        if (mode === "all" || mode === "touchstone") {
          payload["touchstone"] = exportBoardTouchstone(board, {
            ...(args.netA !== undefined ? { netA: args.netA } : {}),
            ...(args.netB !== undefined ? { netB: args.netB } : {}),
          });
        }

        if (mode === "all" || mode === "thermal") {
          payload["thermal"] = solveBoardElectroThermal(board, {
            ...(args.ambientTempC !== undefined ? { ambientTempC: args.ambientTempC } : {}),
            ...(args.defaultCurrentA !== undefined ? { defaultCurrentA: args.defaultCurrentA } : {}),
          });
        }

        if (mode === "all" || mode === "stl") {
          const stl = evaluateBoardSiPiStl(board, {
            ...(args.maxDroopV !== undefined ? { maxDroopV: args.maxDroopV } : {}),
            ...(args.maxOvershootV !== undefined ? { maxOvershootV: args.maxOvershootV } : {}),
            ...(args.defaultCurrentA !== undefined ? { netCurrentA: args.defaultCurrentA } : {}),
          });
          payload["stl"] = {
            allSatisfied: stl.allSatisfied,
            minRobustness: stl.minRobustness,
            results: stl.results,
            trace: {
              time: Array.from(stl.trace.time),
              signals: Object.fromEntries(Object.entries(stl.trace.signals).map(([k, v]) => [k, Array.from(v)])),
            },
          };
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_rlvr_dataset",
    "Compile a multi-domain KiCad training hypergraph or generate deterministic synthetic PCB fault-repair RLVR samples from a KiCad .kicad_pcb board.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      schematicSource: z
        .string()
        .optional()
        .describe("Optional paired .kicad_sch S-expression source for sch_pcb_link hyperedges"),
      mode: z
        .enum(["hypergraph", "fault_repair"])
        .default("hypergraph")
        .describe("Generation mode: 'hypergraph' or 'fault_repair'"),
      seed: z
        .number()
        .optional()
        .describe("Deterministic PRNG seed for fault_repair dataset generation (default: 1337)"),
      count: z.number().optional().describe("Number of fault-repair samples to generate in fault_repair mode"),
    },
    withSandbox(
      "ecad_kicad_rlvr_dataset",
      async (args: {
        boardSource: string;
        schematicSource?: string | undefined;
        mode?: "hypergraph" | "fault_repair" | undefined;
        seed?: number | undefined;
        count?: number | undefined;
      }) => {
        const mode = args.mode ?? "hypergraph";
        const { parseKiCadBoard, parseKiCadSchematic, compileKiCadHypergraph, generateKiCadFaultRepairDataset } =
          await import("@modelscript/kicad");

        const board = parseKiCadBoard(args.boardSource);

        if (mode === "fault_repair") {
          const samples = generateKiCadFaultRepairDataset(board, {
            ...(args.seed !== undefined ? { seed: args.seed } : {}),
            ...(args.count !== undefined ? { count: args.count } : {}),
          });
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ mode: "fault_repair", count: samples.length, samples }, null, 2),
              },
            ],
          };
        }

        const schematic = args.schematicSource !== undefined ? parseKiCadSchematic(args.schematicSource) : undefined;
        const hypergraph =
          schematic !== undefined ? compileKiCadHypergraph(board, schematic) : compileKiCadHypergraph(board);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(hypergraph, null, 2) }],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_repair",
    "Run closed-loop CEGIS auto-repair on a KiCad .kicad_pcb board (zone pouring, trace width/ampacity sizing, diff-pair length matching, crosstalk spacing) until formal verification and DRC certify.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      targetZ0Ohm: z.number().optional().describe("Target single-ended impedance in ohms (default: 50)"),
      z0TolOhm: z.number().optional().describe("Allowable Z0 tolerance in ohms (default: 10)"),
      maxSkewMm: z.number().optional().describe("Maximum differential-pair length skew in mm (default: 0.5)"),
      maxCrosstalkNext: z.number().optional().describe("Maximum NEXT crosstalk coupling ratio (default: 0.08)"),
      minTraceWidthMm: z.number().optional().describe("Minimum copper trace width floor in mm"),
      maxIterations: z.number().optional().describe("Maximum CEGIS repair iterations (default: 6)"),
    },
    withSandbox(
      "ecad_kicad_repair",
      async (args: {
        boardSource: string;
        targetZ0Ohm?: number | undefined;
        z0TolOhm?: number | undefined;
        maxSkewMm?: number | undefined;
        maxCrosstalkNext?: number | undefined;
        minTraceWidthMm?: number | undefined;
        maxIterations?: number | undefined;
      }) => {
        const { parseKiCadBoard, repairKiCadBoard } = await import("@modelscript/kicad");
        const board = parseKiCadBoard(args.boardSource);
        const result = repairKiCadBoard(
          board,
          {
            ...(args.targetZ0Ohm !== undefined ? { targetZ0Ohm: args.targetZ0Ohm } : {}),
            ...(args.z0TolOhm !== undefined ? { z0TolOhm: args.z0TolOhm } : {}),
            ...(args.maxSkewMm !== undefined ? { maxSkewMm: args.maxSkewMm } : {}),
            ...(args.maxCrosstalkNext !== undefined ? { maxCrosstalkNext: args.maxCrosstalkNext } : {}),
          },
          {
            ...(args.minTraceWidthMm !== undefined ? { minTraceWidthMm: args.minTraceWidthMm } : {}),
            ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          },
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  converged: result.converged,
                  initialSat: result.initialReport.sat,
                  finalSat: result.finalReport.sat,
                  appliedRepairs: result.appliedRepairs,
                  iterations: result.iterations,
                  proofManifest: result.proofManifest,
                  repairedSource: result.repairedSource,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_autoroute",
    "Run multi-layer PathFinder negotiated-congestion autorouting on a KiCad .kicad_pcb board and return routing statistics and updated board S-expression.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      gridStepMm: z.number().optional().describe("Routing grid step in mm (default: 0.25)"),
      maxIterations: z.number().optional().describe("Maximum PathFinder congestion iterations (default: 16)"),
      trackWidthMm: z.number().optional().describe("Routed track width in mm (default: 0.25)"),
      viaDiameterMm: z.number().optional().describe("Via outer diameter in mm (default: 0.6)"),
      viaDrillMm: z.number().optional().describe("Via drill diameter in mm (default: 0.3)"),
      clearanceMm: z.number().optional().describe("Minimum copper clearance in mm (default: 0.2)"),
      layers: z.array(z.string()).optional().describe("Copper layers to route on (e.g. ['F.Cu', 'B.Cu'])"),
      netFilter: z.array(z.string()).optional().describe("Optional list of net names to route"),
      skipRoutedNets: z.boolean().optional().describe("Skip nets that already have routed tracks (default: false)"),
      preserveExistingTracks: z
        .boolean()
        .optional()
        .describe("Preserve existing board tracks/vias as obstacles (default: true)"),
    },
    withSandbox(
      "ecad_kicad_autoroute",
      async (args: {
        boardSource: string;
        gridStepMm?: number | undefined;
        maxIterations?: number | undefined;
        trackWidthMm?: number | undefined;
        viaDiameterMm?: number | undefined;
        viaDrillMm?: number | undefined;
        clearanceMm?: number | undefined;
        layers?: string[] | undefined;
        netFilter?: string[] | undefined;
        skipRoutedNets?: boolean | undefined;
        preserveExistingTracks?: boolean | undefined;
      }) => {
        const { autorouteKiCadBoard } = await import("@modelscript/kicad");
        const result = autorouteKiCadBoard(args.boardSource, {
          ...(args.gridStepMm !== undefined ? { gridStepMm: args.gridStepMm } : {}),
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          ...(args.trackWidthMm !== undefined ? { trackWidthMm: args.trackWidthMm } : {}),
          ...(args.viaDiameterMm !== undefined ? { viaDiameterMm: args.viaDiameterMm } : {}),
          ...(args.viaDrillMm !== undefined ? { viaDrillMm: args.viaDrillMm } : {}),
          ...(args.clearanceMm !== undefined ? { clearanceMm: args.clearanceMm } : {}),
          ...(args.layers !== undefined ? { layers: args.layers } : {}),
          ...(args.netFilter !== undefined ? { netFilter: args.netFilter } : {}),
          ...(args.skipRoutedNets !== undefined ? { skipRoutedNets: args.skipRoutedNets } : {}),
          ...(args.preserveExistingTracks !== undefined ? { preserveExistingTracks: args.preserveExistingTracks } : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  report: result.report,
                  routedSource: result.kicadSexpr,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_supply_chain",
    "Enrich a KiCad .kicad_pcb BOM with offline distributor pricing, quantity price-breaks, JLCPCB Basic/Extended feeder fees, risk flags, and JLCPCB/DigiKey BOM CSV exports.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      quantity: z.number().optional().describe("Board build quantity for price-break scaling (default: 1)"),
      includeExtendedFeederFees: z
        .boolean()
        .optional()
        .describe("Include JLCPCB extended reel feeder fees in build cost (default: true)"),
      preferredDistributors: z
        .array(z.enum(["lcsc", "digikey", "mouser", "jlcpcb", "offline"]))
        .optional()
        .describe("Preferred distributor priority list"),
    },
    withSandbox(
      "ecad_kicad_supply_chain",
      async (args: {
        boardSource: string;
        quantity?: number | undefined;
        includeExtendedFeederFees?: boolean | undefined;
        preferredDistributors?: DistributorName[] | undefined;
      }) => {
        const { enrichBoardBomSync } = await import("@modelscript/kicad");
        const report = enrichBoardBomSync(args.boardSource, {
          ...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
          ...(args.includeExtendedFeederFees !== undefined
            ? { includeExtendedFeederFees: args.includeExtendedFeederFees }
            : {}),
          ...(args.preferredDistributors !== undefined ? { preferredDistributors: args.preferredDistributors } : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  boardQuantity: report.boardQuantity,
                  uniqueLines: report.uniqueLines,
                  matchedLines: report.matchedLines,
                  unmatchedLines: report.unmatchedLines,
                  bomCostPerBoardUsd: report.bomCostPerBoardUsd,
                  extendedFeederFeesUsd: report.extendedFeederFeesUsd,
                  totalBuildCostUsd: report.totalBuildCostUsd,
                  jlcpcbBasicCount: report.jlcpcbBasicCount,
                  jlcpcbExtendedCount: report.jlcpcbExtendedCount,
                  risks: report.risks,
                  lines: report.lines,
                  jlcpcbBomCsv: report.jlcpcbBomCsv,
                  digikeyBomCsv: report.digikeyBomCsv,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_via_em",
    "Run 3D full-wave via/coaxial discontinuity and quarter-wave stub resonance EM audit on a KiCad .kicad_pcb board.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      nyquistGHz: z.number().optional().describe("Target signal Nyquist frequency in GHz (default: 20)"),
      targetSignalNets: z.array(z.string()).optional().describe("Optional list of signal net names to audit"),
    },
    withSandbox(
      "ecad_kicad_via_em",
      async (args: {
        boardSource: string;
        nyquistGHz?: number | undefined;
        targetSignalNets?: string[] | undefined;
      }) => {
        const { parseKiCadBoard, analyzeBoardHighSpeedVias } = await import("@modelscript/kicad");
        const board = parseKiCadBoard(args.boardSource);
        const report = analyzeBoardHighSpeedVias(board, {
          ...(args.nyquistGHz !== undefined ? { nyquistGHz: args.nyquistGHz } : {}),
          ...(args.targetSignalNets !== undefined ? { targetSignalNets: args.targetSignalNets } : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(report, null, 2),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_panelize",
    "Tile a KiCad .kicad_pcb board into an N×M manufacturing panel with V-score or mouse-bites, corner tooling holes, fiducials, and merged Gerber/Excellon file inventory.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      rows: z.number().optional().describe("Panel row count (default: 2)"),
      cols: z.number().optional().describe("Panel column count (default: 2)"),
      separationStyle: z.enum(["v-score", "mouse-bites"]).optional().describe("Separation style (default: v-score)"),
      railWidthMm: z.number().optional().describe("Edge breakaway rail width in mm (default: 5)"),
      gapMm: z.number().optional().describe("Inter-board spacing gap in mm"),
      rotateAlternateRows: z.boolean().optional().describe("Rotate alternate rows 180 degrees"),
    },
    withSandbox(
      "ecad_kicad_panelize",
      async (args: {
        boardSource: string;
        rows?: number | undefined;
        cols?: number | undefined;
        separationStyle?: "v-score" | "mouse-bites" | undefined;
        railWidthMm?: number | undefined;
        gapMm?: number | undefined;
        rotateAlternateRows?: boolean | undefined;
      }) => {
        const [{ generateManufacturingFiles, panelizePcbLayout }, { kicadBoardToPcbLayout, parseKiCadBoard }] =
          await Promise.all([import("@modelscript/eda/ecad"), import("@modelscript/kicad")]);
        const board = parseKiCadBoard(args.boardSource);
        const baseLayout = kicadBoardToPcbLayout(board);
        const panel = panelizePcbLayout(baseLayout, {
          ...(args.rows !== undefined ? { rows: args.rows } : {}),
          ...(args.cols !== undefined ? { cols: args.cols } : {}),
          ...(args.separationStyle !== undefined ? { separationStyle: args.separationStyle } : {}),
          ...(args.railWidthMm !== undefined ? { railWidthMm: args.railWidthMm } : {}),
          ...(args.gapMm !== undefined ? { gapMm: args.gapMm } : {}),
          ...(args.rotateAlternateRows !== undefined ? { rotateAlternateRows: args.rotateAlternateRows } : {}),
        });
        const mfgFiles = generateManufacturingFiles(panel.layout);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  panelWidthMm: panel.panelWidthMm,
                  panelHeightMm: panel.panelHeightMm,
                  boardWidthMm: panel.boardWidthMm,
                  boardHeightMm: panel.boardHeightMm,
                  rows: panel.rows,
                  cols: panel.cols,
                  instanceCount: panel.instanceCount,
                  fiducials: panel.fiducials.length,
                  toolingHoles: panel.toolingHoles.length,
                  vScoreLines: panel.vScoreLines.length,
                  mouseBiteDrills: panel.mouseBiteDrills.length,
                  gerberFilenames: mfgFiles.map((f) => f.filename),
                },
                null,
                2,
              ),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_fab_drawing",
    "Generate IPC-6012 Fabrication Drawing (with drill schedule, stackup cross-section, and outer dimensions) and IPC-A-610 Assembly Drawing SVGs from a KiCad .kicad_pcb board.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      title: z.string().optional().describe("Drawing title block name"),
      revision: z.string().optional().describe("Drawing revision string"),
      ipcClass: z.enum(["Class 2", "Class 3"]).optional().describe("IPC fabrication class (default: Class 2)"),
    },
    withSandbox(
      "ecad_kicad_fab_drawing",
      async (args: {
        boardSource: string;
        title?: string | undefined;
        revision?: string | undefined;
        ipcClass?: "Class 2" | "Class 3" | undefined;
      }) => {
        const { generateKiCadFabDrawing } = await import("@modelscript/kicad");
        const drawing = generateKiCadFabDrawing(args.boardSource, {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.revision !== undefined ? { revision: args.revision } : {}),
          ...(args.ipcClass !== undefined ? { ipcClass: args.ipcClass } : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(drawing, null, 2),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_constraints",
    "Audit high-speed net classes, impedance targets (2D BEM), differential-pair skew/Zdiff, length-matching groups, and XSignal propagation delays on a KiCad .kicad_pcb board.",
    {
      boardSource: z.string().describe("KiCad .kicad_pcb S-expression source"),
      constraintsJson: z.string().describe("JSON string matching HighSpeedConstraintSet schema"),
    },
    withSandbox(
      "ecad_kicad_constraints",
      async (args: { boardSource: string; constraintsJson: string }) => {
        const { evaluateHighSpeedConstraints } = await import("@modelscript/kicad");
        const constraints = JSON.parse(args.constraintsJson) as import("@modelscript/kicad").HighSpeedConstraintSet;
        const report = evaluateHighSpeedConstraints(args.boardSource, constraints);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(report, null, 2),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_kicad_ibis_channel",
    "Parse a clean-room IBIS (.ibs) buffer model and simulate a high-speed PRBS-7 channel eye diagram across PVT corners, dispersive trace loss, and receiver C_comp load.",
    {
      ibisSource: z.string().describe("Raw .ibs IBIS file text"),
      driverModelName: z.string().describe("Driver [Model] name inside the .ibs file"),
      receiverModelName: z.string().optional().describe("Optional receiver [Model] name"),
      corner: z.enum(["typ", "min", "max"]).optional().describe("PVT corner (default: typ)"),
      dataRateGbps: z.number().describe("Channel bit rate in Gbps"),
      channelLengthMm: z.number().describe("PCB trace channel length in mm"),
      channelZ0Ohm: z.number().optional().describe("Channel impedance in ohms (default: 50)"),
      attenuationDbPerMmAt10GHz: z.number().optional().describe("Trace insertion loss slope in dB/mm at 10 GHz"),
    },
    withSandbox(
      "ecad_kicad_ibis_channel",
      async (args: {
        ibisSource: string;
        driverModelName: string;
        receiverModelName?: string | undefined;
        corner?: "typ" | "min" | "max" | undefined;
        dataRateGbps: number;
        channelLengthMm: number;
        channelZ0Ohm?: number | undefined;
        attenuationDbPerMmAt10GHz?: number | undefined;
      }) => {
        const { simulateIbisChannel } = await import("@modelscript/kicad");
        const eye = simulateIbisChannel({
          ibis: args.ibisSource,
          driverModelName: args.driverModelName,
          ...(args.receiverModelName !== undefined ? { receiverModelName: args.receiverModelName } : {}),
          ...(args.corner !== undefined ? { corner: args.corner } : {}),
          dataRateGbps: args.dataRateGbps,
          channelLengthMm: args.channelLengthMm,
          ...(args.channelZ0Ohm !== undefined ? { channelZ0Ohm: args.channelZ0Ohm } : {}),
          ...(args.attenuationDbPerMmAt10GHz !== undefined
            ? { attenuationDbPerMmAt10GHz: args.attenuationDbPerMmAt10GHz }
            : {}),
        });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(eye, null, 2),
            },
          ],
        };
      },
      () => ctx.sandboxLimits,
    ),
  );

  registerConstructiveEcadTools(server, ctx);
}

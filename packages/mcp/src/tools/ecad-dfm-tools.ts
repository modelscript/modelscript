// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FabProfileId } from "@modelscript/eda/ecad";
import { z } from "zod";
import { upsertEcadBoardSession } from "../resources.js";
import { withSandbox } from "../sandbox.js";
import type { EcadBoardSession, ServerContext } from "../types.js";
import { jsonToolResult } from "./shared.js";

const FAB_PROFILE_SCHEMA = z
  .enum([
    "jlcpcb-standard-2l",
    "jlcpcb-standard-4l",
    "jlcpcb-hdi",
    "pcbway-standard",
    "sierra-proto",
    "oshpark-2l",
    "eurocircuits-std",
  ])
  .describe("Target fab capability profile ID");

interface ResolvedBoardSource {
  kicadPcb: string;
  session: EcadBoardSession | undefined;
}

function resolveKiCadPcbSource(
  ctx: ServerContext,
  args: { kicadPcb?: string | undefined; boardId?: string | undefined },
): ResolvedBoardSource {
  if (args.boardId !== undefined) {
    const normalized = args.boardId.trim().toLowerCase();
    const session = ctx.ecadBoards?.get(args.boardId) ?? ctx.ecadBoards?.get(normalized);
    if (!session) {
      throw new Error(`ECAD board session '${args.boardId}' was not found in active workspace.`);
    }
    return {
      kicadPcb: args.kicadPcb ?? session.kicadPcb,
      session,
    };
  }
  if (args.kicadPcb !== undefined && args.kicadPcb.trim().length > 0) {
    return { kicadPcb: args.kicadPcb, session: undefined };
  }
  throw new Error("Either 'kicadPcb' source text or an active 'boardId' must be provided.");
}

/**
 * Registers fab-calibrated DFM/DFA, closed-loop auto-repair, CAM round-trip,
 * DFSC BOM optimization, and First-Spin-Right Tapeout Gate tools under `--profile=ecad`.
 */
export function registerEcadDfmTools(server: McpServer, ctx: ServerContext): void {
  server.tool(
    "ecad_fab_dfm_audit",
    "Run fab-calibrated DFM/DFA checks (acid traps, VIPPO, drill aspect ratio, MLCC edge keepout, cost-tier cliffs, and CM CPL rotation offsets) on a KiCad PCB.",
    {
      kicadPcb: z.string().optional().describe("Raw .kicad_pcb S-expression text"),
      boardId: z.string().optional().describe("Active ECAD board session ID (from ecad_create_board or ecad://boards)"),
      fabProfileId: FAB_PROFILE_SCHEMA.optional().describe("Fab capability profile (default: jlcpcb-standard-2l)"),
      boardThicknessMm: z.number().optional().describe("Board thickness in mm (overrides profile default)"),
      layerCount: z.number().int().optional().describe("Explicit copper layer count override"),
      checkCplOrientation: z.boolean().optional().describe("Check CM pick-and-place footprint rotation offsets"),
      checkCostCliffs: z.boolean().optional().describe("Detect features triggering standard-to-advanced cost cliffs"),
    },
    withSandbox(
      "ecad_fab_dfm_audit",
      async (args: {
        kicadPcb?: string | undefined;
        boardId?: string | undefined;
        fabProfileId?: FabProfileId | undefined;
        boardThicknessMm?: number | undefined;
        layerCount?: number | undefined;
        checkCplOrientation?: boolean | undefined;
        checkCostCliffs?: boolean | undefined;
      }) => {
        const [{ runFabDfmAudit }, { kicadBoardToPcbLayout, parseKiCadBoard }] = await Promise.all([
          import("@modelscript/eda/ecad"),
          import("@modelscript/kicad"),
        ]);
        const { kicadPcb, session } = resolveKiCadPcbSource(ctx, args);
        const board = parseKiCadBoard(kicadPcb);
        const layout = kicadBoardToPcbLayout(board);
        const report = runFabDfmAudit(layout, {
          profileId: args.fabProfileId ?? "jlcpcb-standard-2l",
          ...(args.boardThicknessMm !== undefined ? { boardThicknessMm: args.boardThicknessMm } : {}),
          ...(args.layerCount !== undefined ? { layerCount: args.layerCount } : {}),
          ...(args.checkCplOrientation !== undefined ? { checkCplOrientation: args.checkCplOrientation } : {}),
          ...(args.checkCostCliffs !== undefined ? { checkCostCliffs: args.checkCostCliffs } : {}),
        });

        if (session) {
          upsertEcadBoardSession(ctx, {
            id: session.id,
            name: session.name,
            kicadPcb: session.kicadPcb,
            ...(session.kicadSch !== undefined ? { kicadSch: session.kicadSch } : {}),
            drcSummary: report,
            ...(session.bomSummary !== undefined ? { bomSummary: session.bomSummary } : {}),
          });
        }

        return jsonToolResult({
          ...(session ? { boardId: session.id } : {}),
          report,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_dfm_auto_repair",
    "Run closed-loop CEGIS + deterministic DFM auto-repair (trace widening, via drill/annular ring enlargement, VIPPO escape, MLCC edge keepout shift) on a KiCad PCB.",
    {
      kicadPcb: z.string().optional().describe("Raw .kicad_pcb S-expression text"),
      boardId: z.string().optional().describe("Active ECAD board session ID"),
      fabProfileId: FAB_PROFILE_SCHEMA.optional().describe("Fab capability profile (default: jlcpcb-standard-2l)"),
      maxIterations: z.number().int().min(1).max(20).optional().describe("Maximum repair iterations (default: 5)"),
      renderViolationSnapshots: z
        .boolean()
        .optional()
        .describe("Generate zoomed SVG viewport snapshots around any remaining violations"),
      boardThicknessMm: z.number().optional().describe("Board thickness in mm (overrides profile default)"),
    },
    withSandbox(
      "ecad_dfm_auto_repair",
      async (args: {
        kicadPcb?: string | undefined;
        boardId?: string | undefined;
        fabProfileId?: FabProfileId | undefined;
        maxIterations?: number | undefined;
        renderViolationSnapshots?: boolean | undefined;
        boardThicknessMm?: number | undefined;
      }) => {
        const { runClosedLoopDfmRepair } = await import("@modelscript/kicad");
        const { kicadPcb, session } = resolveKiCadPcbSource(ctx, args);
        const result = runClosedLoopDfmRepair(kicadPcb, {
          fabProfileId: args.fabProfileId ?? "jlcpcb-standard-2l",
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          ...(args.renderViolationSnapshots !== undefined
            ? { renderViolationSnapshots: args.renderViolationSnapshots }
            : {}),
          ...(args.boardThicknessMm !== undefined ? { boardThicknessMm: args.boardThicknessMm } : {}),
        });

        if (session) {
          upsertEcadBoardSession(ctx, {
            id: session.id,
            name: session.name,
            kicadPcb: result.repairedSource,
            ...(session.kicadSch !== undefined ? { kicadSch: session.kicadSch } : {}),
            drcSummary: result.finalAudit,
            ...(session.bomSummary !== undefined ? { bomSummary: session.bomSummary } : {}),
          });
        }

        return jsonToolResult({
          ...(session ? { boardId: session.id } : {}),
          converged: result.converged,
          fabProfileId: result.fabProfileId,
          iterations: result.iterations,
          appliedActions: result.appliedActions,
          initialAudit: result.initialAudit,
          finalAudit: result.finalAudit,
          remainingViolationViewports: result.remainingViolationViewports,
          repairedSource: result.repairedSource,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_cam_roundtrip_verify",
    "Export RS-274X Gerbers, Excellon drill, ODB++, and IPC-2581, re-import each CAM artifact, and verify LVS netlist equivalence and cross-format geometry parity.",
    {
      kicadPcb: z.string().optional().describe("Raw .kicad_pcb S-expression text"),
      boardId: z.string().optional().describe("Active ECAD board session ID"),
      verifyGerber: z.boolean().optional().describe("Verify RS-274X Gerber + Excellon round-trip (default: true)"),
      verifyOdb: z.boolean().optional().describe("Verify ODB++ round-trip + LVS (default: true)"),
      verifyIpc2581: z.boolean().optional().describe("Verify IPC-2581 round-trip + LVS (default: true)"),
      verifyCrossFormatParity: z
        .boolean()
        .optional()
        .describe("Verify ODB++ vs IPC-2581 cross-format parity (default: true)"),
      bboxToleranceMm: z.number().optional().describe("Bounding box parity tolerance in mm (default: 0.5)"),
      boardName: z.string().optional().describe("Board name metadata for CAM exports"),
    },
    withSandbox(
      "ecad_cam_roundtrip_verify",
      async (args: {
        kicadPcb?: string | undefined;
        boardId?: string | undefined;
        verifyGerber?: boolean | undefined;
        verifyOdb?: boolean | undefined;
        verifyIpc2581?: boolean | undefined;
        verifyCrossFormatParity?: boolean | undefined;
        bboxToleranceMm?: number | undefined;
        boardName?: string | undefined;
      }) => {
        const [{ verifyCamRoundTrip }, { kicadBoardToPcbLayout, parseKiCadBoard }] = await Promise.all([
          import("@modelscript/eda/ecad"),
          import("@modelscript/kicad"),
        ]);
        const { kicadPcb, session } = resolveKiCadPcbSource(ctx, args);
        const board = parseKiCadBoard(kicadPcb);
        const layout = kicadBoardToPcbLayout(board);
        const report = verifyCamRoundTrip(layout, {
          ...(args.verifyGerber !== undefined ? { verifyGerber: args.verifyGerber } : {}),
          ...(args.verifyOdb !== undefined ? { verifyOdb: args.verifyOdb } : {}),
          ...(args.verifyIpc2581 !== undefined ? { verifyIpc2581: args.verifyIpc2581 } : {}),
          ...(args.verifyCrossFormatParity !== undefined
            ? { verifyCrossFormatParity: args.verifyCrossFormatParity }
            : {}),
          ...(args.bboxToleranceMm !== undefined ? { bboxToleranceMm: args.bboxToleranceMm } : {}),
          ...(args.boardName !== undefined ? { boardName: args.boardName } : {}),
        });

        return jsonToolResult({
          ...(session ? { boardId: session.id } : {}),
          report,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_dfsc_optimize_bom",
    "Optimize a KiCad PCB BOM for supply chain & JLCPCB Basic parts: eliminates extended reel fees and obsolete/out-of-stock risks with drop-in alternate MPNs across quantity breaks.",
    {
      kicadPcb: z.string().optional().describe("Raw .kicad_pcb S-expression text"),
      boardId: z.string().optional().describe("Active ECAD board session ID"),
      boardQuantity: z.number().int().min(1).optional().describe("Primary build quantity (default: 5)"),
      quantityBreaks: z
        .array(z.number().int().min(1))
        .optional()
        .describe("Quantity breaks to price (default: [5, 50, 500])"),
      extendedFeederFeeUsd: z.number().optional().describe("Extended reel setup fee in USD (default: 3.0)"),
      preferJlcpcbBasic: z
        .boolean()
        .optional()
        .describe("Prefer JLCPCB Basic parts when selecting alternates (default: true)"),
    },
    withSandbox(
      "ecad_dfsc_optimize_bom",
      async (args: {
        kicadPcb?: string | undefined;
        boardId?: string | undefined;
        boardQuantity?: number | undefined;
        quantityBreaks?: number[] | undefined;
        extendedFeederFeeUsd?: number | undefined;
        preferJlcpcbBasic?: boolean | undefined;
      }) => {
        const { optimizeBomForManufacturing } = await import("@modelscript/kicad");
        const { kicadPcb, session } = resolveKiCadPcbSource(ctx, args);
        const report = await optimizeBomForManufacturing(kicadPcb, {
          ...(args.boardQuantity !== undefined ? { boardQuantity: args.boardQuantity } : {}),
          ...(args.quantityBreaks !== undefined ? { quantityBreaks: args.quantityBreaks } : {}),
          ...(args.extendedFeederFeeUsd !== undefined ? { extendedFeederFeeUsd: args.extendedFeederFeeUsd } : {}),
          ...(args.preferJlcpcbBasic !== undefined ? { preferJlcpcbBasic: args.preferJlcpcbBasic } : {}),
        });

        if (session) {
          upsertEcadBoardSession(ctx, {
            id: session.id,
            name: session.name,
            kicadPcb: session.kicadPcb,
            ...(session.kicadSch !== undefined ? { kicadSch: session.kicadSch } : {}),
            ...(session.drcSummary !== undefined ? { drcSummary: session.drcSummary } : {}),
            bomSummary: report,
          });
        }

        return jsonToolResult({
          ...(session ? { boardId: session.id } : {}),
          report,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_first_spin_tapeout_gate",
    "Run the unified 6-domain First-Spin-Right Tapeout Gate (Fab DFM, CAM round-trip, DFSC BOM, IPC-2221 thermal/SI parasitics, 3D enclosure clearance, and datasheet/firmware design review).",
    {
      kicadPcb: z.string().optional().describe("Raw .kicad_pcb S-expression text"),
      boardId: z.string().optional().describe("Active ECAD board session ID"),
      kicadSch: z.string().optional().describe("Optional .kicad_sch S-expression text"),
      fabProfileId: FAB_PROFILE_SCHEMA.optional().describe("Target fab profile (default: jlcpcb-standard-4l)"),
      boardQuantity: z.number().int().min(1).optional().describe("Build quantity for DFSC pricing (default: 5)"),
      verifyCamRoundTrip: z
        .boolean()
        .optional()
        .describe("Enable CAM round-trip export/import verification (default: true)"),
      enclosureClearanceMm: z
        .number()
        .optional()
        .describe("Required top-headroom enclosure clearance in mm (default: 1.0)"),
      enclosureInnerHeightMm: z.number().optional().describe("Optional fixed inner enclosure height budget in mm"),
      componentHeightsMm: z
        .record(z.string(), z.number())
        .optional()
        .describe("Optional explicit component height overrides in mm keyed by refDes"),
      maxAmbientTempC: z.number().optional().describe("Maximum ambient temperature in C (default: 25)"),
      maxTempRiseC: z
        .number()
        .optional()
        .describe("Maximum allowable IPC-2221 trace temperature rise in C (default: 30)"),
      netCurrentsA: z
        .record(z.string(), z.number())
        .optional()
        .describe("Expected RMS/DC currents in A keyed by net name"),
    },
    withSandbox(
      "ecad_first_spin_tapeout_gate",
      async (args: {
        kicadPcb?: string | undefined;
        boardId?: string | undefined;
        kicadSch?: string | undefined;
        fabProfileId?: FabProfileId | undefined;
        boardQuantity?: number | undefined;
        verifyCamRoundTrip?: boolean | undefined;
        enclosureClearanceMm?: number | undefined;
        enclosureInnerHeightMm?: number | undefined;
        componentHeightsMm?: Record<string, number> | undefined;
        maxAmbientTempC?: number | undefined;
        maxTempRiseC?: number | undefined;
        netCurrentsA?: Record<string, number> | undefined;
      }) => {
        const { runFirstSpinTapeoutGate } = await import("@modelscript/kicad");
        const { kicadPcb, session } = resolveKiCadPcbSource(ctx, args);
        const effectiveSch = args.kicadSch ?? session?.kicadSch;
        const report = await runFirstSpinTapeoutGate({
          kicadPcb,
          ...(effectiveSch !== undefined ? { kicadSch: effectiveSch } : {}),
          ...(args.fabProfileId !== undefined ? { fabProfileId: args.fabProfileId } : {}),
          ...(args.boardQuantity !== undefined ? { boardQuantity: args.boardQuantity } : {}),
          ...(args.verifyCamRoundTrip !== undefined ? { verifyCamRoundTrip: args.verifyCamRoundTrip } : {}),
          ...(args.enclosureClearanceMm !== undefined ? { enclosureClearanceMm: args.enclosureClearanceMm } : {}),
          ...(args.enclosureInnerHeightMm !== undefined ? { enclosureInnerHeightMm: args.enclosureInnerHeightMm } : {}),
          ...(args.componentHeightsMm !== undefined ? { componentHeightsMm: args.componentHeightsMm } : {}),
          ...(args.maxAmbientTempC !== undefined ? { maxAmbientTempC: args.maxAmbientTempC } : {}),
          ...(args.maxTempRiseC !== undefined ? { maxTempRiseC: args.maxTempRiseC } : {}),
          ...(args.netCurrentsA !== undefined ? { netCurrentsA: args.netCurrentsA } : {}),
        });

        if (session) {
          upsertEcadBoardSession(ctx, {
            id: session.id,
            name: session.name,
            kicadPcb: session.kicadPcb,
            ...(effectiveSch !== undefined ? { kicadSch: effectiveSch } : {}),
            drcSummary: report.gates.dfm.report,
            bomSummary: report.gates.dfsc.report,
          });
        }

        return jsonToolResult({
          ...(session ? { boardId: session.id } : {}),
          report,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_fab_release_bundle",
    "Generate a complete One-Click Fab Release Bundle (Gerbers, Excellon drill, IPC-2581, ODB++, DFSC-patched BOM CSVs, CM rotation-corrected CPL CSV, SVG fab drawing, tapeout certificates, and USTAR TAR archive).",
    {
      kicadPcb: z.string().optional().describe("Raw .kicad_pcb S-expression text"),
      boardId: z.string().optional().describe("Active ECAD board session ID"),
      kicadSch: z.string().optional().describe("Optional .kicad_sch S-expression text"),
      boardName: z
        .string()
        .optional()
        .describe("Board/project name for output filenames (default: session name or modelscript-pcb)"),
      fabProfileId: FAB_PROFILE_SCHEMA.optional().describe(
        "Target fab profile (auto-selected by layer count if omitted)",
      ),
      boardQuantity: z.number().int().min(1).optional().describe("Build quantity for DFSC BOM pricing (default: 5)"),
      autoRepairBeforeRelease: z
        .boolean()
        .optional()
        .describe("Run closed-loop DFM auto-repair before packaging (default: false)"),
      applyDfscMpnPatches: z
        .boolean()
        .optional()
        .describe("Apply DFSC basic/active MPN patches to BOM CSVs (default: true)"),
      includeFabDrawing: z
        .boolean()
        .optional()
        .describe("Include Sheet 1/2 fabrication & assembly SVGs (default: true)"),
      includeOdb: z.boolean().optional().describe("Include ODB++ job directory files (default: true)"),
      includeIpc2581: z.boolean().optional().describe("Include IPC-2581C XML file (default: true)"),
      verifyCamRoundTrip: z
        .boolean()
        .optional()
        .describe("Run CAM round-trip LVS/geometry verification (default: true)"),
      enclosureInnerHeightMm: z.number().optional().describe("Optional fixed inner enclosure height budget in mm"),
      netCurrentsA: z
        .record(z.string(), z.number())
        .optional()
        .describe("Expected RMS/DC currents in A keyed by net name"),
      includeFileContents: z
        .boolean()
        .optional()
        .describe(
          "Include full generated text file map in the JSON response (default: false, returns manifest + archive size)",
        ),
    },
    withSandbox(
      "ecad_fab_release_bundle",
      async (args: {
        kicadPcb?: string | undefined;
        boardId?: string | undefined;
        kicadSch?: string | undefined;
        boardName?: string | undefined;
        fabProfileId?: FabProfileId | undefined;
        boardQuantity?: number | undefined;
        autoRepairBeforeRelease?: boolean | undefined;
        applyDfscMpnPatches?: boolean | undefined;
        includeFabDrawing?: boolean | undefined;
        includeOdb?: boolean | undefined;
        includeIpc2581?: boolean | undefined;
        verifyCamRoundTrip?: boolean | undefined;
        enclosureInnerHeightMm?: number | undefined;
        netCurrentsA?: Record<string, number> | undefined;
        includeFileContents?: boolean | undefined;
      }) => {
        const { generateFabReleaseBundle } = await import("@modelscript/kicad");
        const { kicadPcb, session } = resolveKiCadPcbSource(ctx, args);
        const effectiveSch = args.kicadSch ?? session?.kicadSch;
        const effectiveBoardName = args.boardName ?? session?.name;
        const bundle = await generateFabReleaseBundle({
          kicadPcb,
          ...(effectiveSch !== undefined ? { kicadSch: effectiveSch } : {}),
          ...(effectiveBoardName !== undefined ? { boardName: effectiveBoardName } : {}),
          ...(args.fabProfileId !== undefined ? { fabProfileId: args.fabProfileId } : {}),
          ...(args.boardQuantity !== undefined ? { boardQuantity: args.boardQuantity } : {}),
          ...(args.autoRepairBeforeRelease !== undefined
            ? { autoRepairBeforeRelease: args.autoRepairBeforeRelease }
            : {}),
          ...(args.applyDfscMpnPatches !== undefined ? { applyDfscMpnPatches: args.applyDfscMpnPatches } : {}),
          ...(args.includeFabDrawing !== undefined ? { includeFabDrawing: args.includeFabDrawing } : {}),
          ...(args.includeOdb !== undefined ? { includeOdb: args.includeOdb } : {}),
          ...(args.includeIpc2581 !== undefined ? { includeIpc2581: args.includeIpc2581 } : {}),
          ...(args.verifyCamRoundTrip !== undefined ? { verifyCamRoundTrip: args.verifyCamRoundTrip } : {}),
          ...(args.enclosureInnerHeightMm !== undefined ? { enclosureInnerHeightMm: args.enclosureInnerHeightMm } : {}),
          ...(args.netCurrentsA !== undefined ? { netCurrentsA: args.netCurrentsA } : {}),
        });

        if (session) {
          upsertEcadBoardSession(ctx, {
            id: session.id,
            name: session.name,
            kicadPcb: bundle.repairedSource ?? session.kicadPcb,
            ...(effectiveSch !== undefined ? { kicadSch: effectiveSch } : {}),
            drcSummary: bundle.tapeoutGate.gates.dfm.report,
            bomSummary: bundle.tapeoutGate.gates.dfsc.report,
          });
        }

        return jsonToolResult({
          ...(session ? { boardId: session.id } : {}),
          boardName: bundle.boardName,
          fabProfileId: bundle.fabProfileId,
          readyForFab: bundle.readyForFab,
          manifest: bundle.manifest,
          tarByteLength: bundle.tarArchive.byteLength,
          cplRowsCorrected: bundle.cplRowsCorrected,
          appliedMpnPatches: bundle.appliedMpnPatches,
          tapeoutGateSummary: {
            readyForTapeout: bundle.tapeoutGate.readyForTapeout,
            overallScore: bundle.tapeoutGate.overallScore,
            blockerCount: bundle.tapeoutGate.blockers.length,
            blockers: bundle.tapeoutGate.blockers,
          },
          ...(bundle.repairedSource !== undefined ? { repairedSource: bundle.repairedSource } : {}),
          ...(args.includeFileContents ? { files: bundle.files } : {}),
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_dfm_benchmark",
    "Run the multi-board PCB DFM benchmark suite measuring initial vs. post-repair pass rates, LVS preservation, CAM round-trip parity, RLVR reward lift, and optional kicad-cli DRC parity.",
    {
      includeTortureFixture: z
        .boolean()
        .optional()
        .describe("Include the repository torture-test.kicad_pcb fixture if available (default: false)"),
      runAutoRepair: z
        .boolean()
        .optional()
        .describe("Run closed-loop DFM auto-repair on each benchmark board (default: true)"),
      verifyCamRoundTrip: z.boolean().optional().describe("Verify CAM round-trip LVS/geometry parity (default: true)"),
    },
    withSandbox(
      "ecad_dfm_benchmark",
      async (args: {
        includeTortureFixture?: boolean | undefined;
        runAutoRepair?: boolean | undefined;
        verifyCamRoundTrip?: boolean | undefined;
      }) => {
        const { runDfmBenchmarkSuite } = await import("@modelscript/kicad");
        const report = await runDfmBenchmarkSuite({
          ...(args.includeTortureFixture !== undefined ? { includeTortureFixture: args.includeTortureFixture } : {}),
          ...(args.runAutoRepair !== undefined ? { runAutoRepair: args.runAutoRepair } : {}),
          ...(args.verifyCamRoundTrip !== undefined ? { verifyCamRoundTrip: args.verifyCamRoundTrip } : {}),
        });
        return jsonToolResult({ report });
      },
      () => ctx.sandboxLimits,
    ),
  );
}

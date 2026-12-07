// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PCBLayout } from "@modelscript/eda/ecad";
import type { KiCadBoard } from "@modelscript/kicad";
import { z } from "zod";
import { upsertEcadBoardSession } from "../resources.js";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { jsonToolResult } from "./shared.js";

// Typed bridges for constructive exports integrated into package barrels in Phase 2.
interface ConstructiveKiCadExports {
  createEmptyKiCadBoard: (options?: {
    widthMm?: number;
    heightMm?: number;
    layers?: number;
    thicknessMm?: number;
    boardName?: string;
    originXMm?: number;
    originYMm?: number;
    polygonVertices?: [number, number][];
  }) => string;
  addFootprintsToKiCadBoard: (
    kicadSexpr: string,
    parts: Array<{
      refDes: string;
      footprint: string;
      value?: string;
      mpn?: string;
      xMm?: number;
      yMm?: number;
      rotationDeg?: number;
      layer?: "F.Cu" | "B.Cu";
      pinCount?: number;
    }>,
  ) => { kicadSexpr: string; added: string[] };
  connectKiCadNets: (
    kicadSexpr: string,
    connections: Array<{ netName: string; pins: string[] }>,
  ) => { kicadSexpr: string; netsUpdated: string[] };
  moveKiCadFootprint: (
    kicadSexpr: string,
    moves: Array<{
      refDes: string;
      xMm: number;
      yMm: number;
      rotationDeg?: number;
      layer?: "F.Cu" | "B.Cu";
    }>,
  ) => { kicadSexpr: string; moved: string[] };
  setKiCadBoardOutline: (
    kicadSexpr: string,
    outline: {
      widthMm?: number;
      heightMm?: number;
      originXMm?: number;
      originYMm?: number;
      vertices?: [number, number][];
    },
  ) => string;
  addKiCadGroundPour: (
    kicadSexpr: string,
    options?: {
      netName?: string;
      layer?: string;
      clearanceMm?: number;
      minThicknessMm?: number;
      pourNow?: boolean;
    },
  ) => { kicadSexpr: string; filledAreaMm2: number; polygonCount: number };
  autoplaceKiCadBoard: (
    source: string | KiCadBoard,
    options?: {
      gridMm?: number;
      componentClearanceMm?: number;
      edgeMarginMm?: number;
      edgeAnchors?: Record<string, "north" | "south" | "east" | "west">;
      lockedComponents?: string[];
      maxIterations?: number;
      seed?: number;
      preserveTraces?: boolean;
    },
  ) => {
    kicadSexpr: string;
    pcb: KiCadBoard;
    report: {
      initialHpwlMm: number;
      finalHpwlMm: number;
      hpwlReductionPct: number;
      overlapCount: number;
      outOfBoundsCount: number;
      keepoutViolations: number;
      iterations: number;
      placements: Array<{
        name: string;
        x: number;
        y: number;
        angle: number;
        widthMm: number;
        heightMm: number;
        edgeAnchored?: string | null;
        locked: boolean;
      }>;
    };
  };
  searchParts: (query: {
    query?: string;
    mpn?: string;
    value?: string;
    packageName?: string;
    inStockOnly?: boolean;
    jlcpcbBasicOnly?: boolean;
    maxUnitPriceUsd?: number;
    limit?: number;
  }) => Promise<unknown[]>;
  estimateFabQuote: (
    board: string | KiCadBoard,
    options?: {
      quantity?: number;
      surfaceFinish?: "HASL" | "LEAD_FREE_HASL" | "ENIG";
      thicknessMm?: number;
      solderMaskColor?: string;
      assembleSmt?: boolean;
      vendors?: Array<"jlcpcb" | "pcbway" | "oshpark">;
    },
  ) => Promise<unknown>;
  exportToKiCadPcb: (layout: PCBLayout) => string;
  parseKiCadBoard: (source: string) => KiCadBoard;
  kicadBoardToPcbLayout: (board: KiCadBoard) => PCBLayout;
  parseDatasheetSpec: (datasheetText: string) => unknown;
  synthesizeBoardFromPrompt: (request: {
    prompt: string;
    datasheetTexts?: string[];
    boardName?: string;
    includeEnclosure?: boolean;
    includeQuote?: boolean;
    seed?: number;
  }) => Promise<{
    boardName: string;
    widthMm: number;
    heightMm: number;
    layerCount: number;
    kicadSch: string;
    kicadPcb: string;
    bom: unknown[];
    drcReport: unknown;
    placementReport: unknown;
    routeReport: unknown;
    enclosure?: unknown;
    fabQuote?: unknown;
    parsedDatasheets: unknown[];
    stepsLog: string[];
  }>;
  computeKiCadDiffCard: (beforeSexpr: string, afterSexpr: string, options?: { includeDrc?: boolean }) => unknown;
  generateKiCadActionPluginPy: (options?: { serverUrl?: string; pluginName?: string }) => string;
  KiCadLocalProjectManager: new (options: { projectDir: string }) => {
    openProject: () => Promise<unknown>;
    stageDiff: (proposedPcbSexpr: string) => Promise<unknown>;
    applyDiffCard: (proposedPcbSexpr: string) => Promise<unknown>;
    rollbackLastChange: () => Promise<unknown>;
    runLocalChecks: () => Promise<unknown>;
    exportLocalArtifacts: (outDir?: string) => Promise<unknown>;
  };
  atopileSchematicToKiCadSch: (model: unknown) => string;
  buildFabOrderPayload: (
    board: string | KiCadBoard,
    options: {
      vendor: "jlcpcb" | "pcbway" | "macrofab";
      quantity?: number;
      surfaceFinish?: "HASL" | "LEAD_FREE_HASL" | "ENIG";
      assembleSmt?: boolean;
      shippingAddress?: { name: string; country: string; city?: string };
    },
  ) => Promise<unknown>;
  submitFabOrder: (
    payload: unknown,
    options?: { dryRun?: boolean; endpointUrl?: string; apiKey?: string },
  ) => Promise<unknown>;
}

interface ConstructiveAtopileExports {
  searchHardwareBlocks: (
    query: string,
    category?: string,
  ) => Array<{
    id: string;
    name: string;
    category: string;
    description: string;
    tags: string[];
    atoSource: string;
    defaultFootprints: Record<string, string>;
    electricalSpecs: Record<string, string>;
  }>;
  getHardwareBlock: (id: string) =>
    | {
        id: string;
        name: string;
        category: string;
        description: string;
        atoSource: string;
      }
    | undefined;
  compileAtopileToPcb: (
    source: string,
    options?: {
      entryModule?: string;
      boardWidthMm?: number;
      boardHeightMm?: number;
      edgeMarginMm?: number;
      autoroute?: boolean;
      clearanceMm?: number;
      seed?: number;
    },
  ) => {
    layout: PCBLayout;
    elaboration: { entryModule: string };
    placementReport: {
      initialHpwlMm: number;
      finalHpwlMm: number;
      overlapCount: number;
    };
    routeReport?: unknown;
    drcReport: {
      totalChecks: number;
      passRate: number;
      violations: unknown[];
    };
  };
  compileAtopileToSchematicModel: (source: string, options?: { title?: string; entryModule?: string }) => unknown;
  applyIncrementalAtopileEco: (
    previousLayout: PCBLayout,
    newSource: string,
    options?: {
      entryModule?: string;
      boardWidthMm?: number;
      boardHeightMm?: number;
      autoroute?: boolean;
      seed?: number;
    },
  ) => {
    layout: PCBLayout;
    ecoSummary: unknown;
    placementReport: unknown;
    routeReport?: unknown;
    drcReport: unknown;
  };
}

interface ConstructiveEdaExports {
  generatePcbEnclosure: (
    layout: PCBLayout,
    options?: {
      name?: string;
      wallThicknessMm?: number;
      xyClearanceMm?: number;
      bottomClearanceMm?: number;
      topHeadroomMm?: number;
      includeLid?: boolean;
      includeStandoffs?: boolean;
      autoPortCutouts?: boolean;
      boardThicknessMm?: number;
    },
  ) => {
    dimensionsMm: Record<string, number>;
    cutouts: unknown[];
    standoffs: unknown[];
    clearanceReport: unknown;
    stepEnclosure: string;
    stepCombined: string;
  };
  PcbCollabSession: new (
    initialLayout: PCBLayout,
    peerId: string,
  ) => {
    mergeRemoteOps: (ops: readonly unknown[]) => { applied: number; ignored: number };
    moveComponent: (refDes: string, x: number, y: number, angle?: number) => unknown;
    addTrack: (trackId: string, trace: unknown) => unknown;
    addVia: (viaId: string, via: unknown) => unknown;
    addComment: (input: {
      author: string;
      xMm: number;
      yMm: number;
      layer: string;
      refDes?: string;
      text: string;
    }) => unknown;
    createSnapshot: (label: string) => unknown;
    listSnapshots: () => unknown[];
    exportOpsSince: (lamport: number) => unknown[];
    getComments: () => unknown[];
    getLayout: () => PCBLayout;
  };
  McuFirmwareSimulator: new (
    layout: PCBLayout,
    options?: { vccVolts?: number; tickPeriodUs?: number },
  ) => {
    loadArduinoSketch: (sketchSource: string) => void;
    setButtonState: (refDes: string, pressed: boolean) => void;
    runForMs: (durationMs: number) => {
      tick: number;
      timeUs: number;
      leds: unknown[];
      buttons: unknown[];
      serialOutput: string[];
      oled?: { textLines: string[] };
      netStates: Record<string, 0 | 1>;
    };
    exportVcd: () => string;
  };
}

async function loadKiCadExports(): Promise<ConstructiveKiCadExports> {
  return (await import("@modelscript/kicad")) as unknown as ConstructiveKiCadExports;
}

async function loadAtopileExports(): Promise<ConstructiveAtopileExports> {
  return (await import("@modelscript/atopile")) as unknown as ConstructiveAtopileExports;
}

async function loadEdaExports(): Promise<ConstructiveEdaExports> {
  return (await import("@modelscript/eda/ecad")) as unknown as ConstructiveEdaExports;
}

/**
 * Registers the 18 constructive KiCad / Atopile / Collaboration / Firmware /
 * Enclosure / Fulfillment MCP tools for end-to-end LLM hardware engineering.
 */
export function registerConstructiveEcadTools(server: McpServer, ctx: ServerContext): void {
  server.tool(
    "ecad_search_parts",
    "Search distributor parts (offline/live catalog) and verified reusable Atopile hardware circuit blocks by keyword, category, or package.",
    {
      query: z.string().describe("Keyword query (e.g. '10k 0603', 'usb-c', 'buck', 'stm32')"),
      category: z
        .string()
        .optional()
        .describe(
          "Optional filter: 'all', 'parts', 'blocks', or block category ('power', 'mcu', 'interface', 'indicator', 'debug')",
        ),
      packageName: z.string().optional().describe("Optional footprint/package filter (e.g. '0603', 'QFN-32')"),
      inStockOnly: z.boolean().optional().describe("Restrict part results to in-stock offers"),
      jlcpcbBasicOnly: z.boolean().optional().describe("Restrict part results to JLCPCB Basic parts"),
      limit: z.number().optional().describe("Maximum part results to return (default: 15)"),
    },
    withSandbox(
      "ecad_search_parts",
      async (args: {
        query: string;
        category?: string | undefined;
        packageName?: string | undefined;
        inStockOnly?: boolean | undefined;
        jlcpcbBasicOnly?: boolean | undefined;
        limit?: number | undefined;
      }) => {
        const [{ searchParts }, { searchHardwareBlocks }] = await Promise.all([
          loadKiCadExports(),
          loadAtopileExports(),
        ]);

        const scope = args.category?.trim().toLowerCase();
        const searchPartsEnabled = scope !== "blocks";
        const searchBlocksEnabled = scope !== "parts";
        const blockCategory = scope && scope !== "all" && scope !== "parts" && scope !== "blocks" ? scope : undefined;

        const parts = searchPartsEnabled
          ? await searchParts({
              query: args.query,
              ...(args.packageName !== undefined ? { packageName: args.packageName } : {}),
              ...(args.inStockOnly !== undefined ? { inStockOnly: args.inStockOnly } : {}),
              ...(args.jlcpcbBasicOnly !== undefined ? { jlcpcbBasicOnly: args.jlcpcbBasicOnly } : {}),
              limit: args.limit ?? 15,
            })
          : [];

        const blocks = searchBlocksEnabled ? searchHardwareBlocks(args.query, blockCategory) : [];

        return jsonToolResult({
          query: args.query,
          parts,
          blocks,
          partCount: parts.length,
          blockCount: blocks.length,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_create_board",
    "Create an empty KiCad 8 .kicad_pcb board with 2 or 4 copper layers, FR4 stackup, net 0, and rectangular or polygonal Edge.Cuts outline.",
    {
      widthMm: z.number().optional().describe("Board width in mm (default: 100)"),
      heightMm: z.number().optional().describe("Board height in mm (default: 80)"),
      layers: z.number().optional().describe("Copper layer count: 2 or 4 (default: 2)"),
      thicknessMm: z.number().optional().describe("Total board thickness in mm (default: 1.6)"),
      boardName: z.string().optional().describe("Optional board title"),
      originXMm: z.number().optional().describe("Board origin X in mm (default: 0)"),
      originYMm: z.number().optional().describe("Board origin Y in mm (default: 0)"),
      polygonVertices: z
        .array(z.tuple([z.number(), z.number()]))
        .optional()
        .describe("Optional custom closed polygon vertices [x, y] in mm for Edge.Cuts"),
    },
    withSandbox(
      "ecad_create_board",
      async (args: {
        widthMm?: number | undefined;
        heightMm?: number | undefined;
        layers?: number | undefined;
        thicknessMm?: number | undefined;
        boardName?: string | undefined;
        originXMm?: number | undefined;
        originYMm?: number | undefined;
        polygonVertices?: [number, number][] | undefined;
      }) => {
        const { createEmptyKiCadBoard } = await loadKiCadExports();
        const kicadSexpr = createEmptyKiCadBoard({
          ...(args.widthMm !== undefined ? { widthMm: args.widthMm } : {}),
          ...(args.heightMm !== undefined ? { heightMm: args.heightMm } : {}),
          ...(args.layers !== undefined ? { layers: args.layers } : {}),
          ...(args.thicknessMm !== undefined ? { thicknessMm: args.thicknessMm } : {}),
          ...(args.boardName !== undefined ? { boardName: args.boardName } : {}),
          ...(args.originXMm !== undefined ? { originXMm: args.originXMm } : {}),
          ...(args.originYMm !== undefined ? { originYMm: args.originYMm } : {}),
          ...(args.polygonVertices !== undefined ? { polygonVertices: args.polygonVertices } : {}),
        });
        const session = upsertEcadBoardSession(ctx, {
          name: args.boardName ?? "new-board",
          kicadPcb: kicadSexpr,
        });
        return jsonToolResult({
          boardId: session.id,
          kicadSexpr,
          widthMm: args.widthMm ?? 100,
          heightMm: args.heightMm ?? 80,
          layers: args.layers === 4 ? 4 : 2,
          thicknessMm: args.thicknessMm ?? 1.6,
          ...(args.boardName !== undefined ? { boardName: args.boardName } : {}),
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_add_parts",
    "Instantiate standard SMD/THT footprints (0402/0603/0805/1206, SOT-23, SOT-223, SOIC-8/16, QFN-32, USB-C, PinHeader, SW_Push, MountingHole_M3, DIP) onto a KiCad .kicad_pcb board.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      parts: z
        .array(
          z.object({
            refDes: z.string().describe("Reference designator (e.g. 'R1', 'U1', 'J1')"),
            footprint: z
              .string()
              .describe("Standard footprint name (e.g. '0603', 'SOIC-8', 'USB-C', 'PinHeader_1x04')"),
            value: z.string().optional().describe("Component value (e.g. '10k', '100nF')"),
            mpn: z.string().optional().describe("Manufacturer Part Number"),
            xMm: z.number().optional().describe("X coordinate in mm (auto-placed if omitted)"),
            yMm: z.number().optional().describe("Y coordinate in mm (auto-placed if omitted)"),
            rotationDeg: z.number().optional().describe("Rotation angle in degrees (default: 0)"),
            layer: z.enum(["F.Cu", "B.Cu"]).optional().describe("Placement copper layer (default: 'F.Cu')"),
            pinCount: z.number().optional().describe("Optional explicit pin count for generic or header footprints"),
          }),
        )
        .describe("Components to instantiate"),
    },
    withSandbox(
      "ecad_add_parts",
      async (args: {
        kicadSexpr: string;
        parts: Array<{
          refDes: string;
          footprint: string;
          value?: string | undefined;
          mpn?: string | undefined;
          xMm?: number | undefined;
          yMm?: number | undefined;
          rotationDeg?: number | undefined;
          layer?: "F.Cu" | "B.Cu" | undefined;
          pinCount?: number | undefined;
        }>;
      }) => {
        const { addFootprintsToKiCadBoard } = await loadKiCadExports();
        const cleanedParts = args.parts.map((p) => ({
          refDes: p.refDes,
          footprint: p.footprint,
          ...(p.value !== undefined ? { value: p.value } : {}),
          ...(p.mpn !== undefined ? { mpn: p.mpn } : {}),
          ...(p.xMm !== undefined ? { xMm: p.xMm } : {}),
          ...(p.yMm !== undefined ? { yMm: p.yMm } : {}),
          ...(p.rotationDeg !== undefined ? { rotationDeg: p.rotationDeg } : {}),
          ...(p.layer !== undefined ? { layer: p.layer } : {}),
          ...(p.pinCount !== undefined ? { pinCount: p.pinCount } : {}),
        }));
        const result = addFootprintsToKiCadBoard(args.kicadSexpr, cleanedParts);
        return jsonToolResult({
          kicadSexpr: result.kicadSexpr,
          added: result.added,
          addedCount: result.added.length,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_connect_nets",
    "Declare nets and wire REF.PIN pad connections inside a KiCad .kicad_pcb S-expression.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      connections: z
        .array(
          z.object({
            netName: z.string().describe("Net name (e.g. 'VCC_3V3', 'GND', 'SDA')"),
            pins: z.array(z.string()).describe("List of 'REF.PIN' endpoints (e.g. ['R1.1', 'U1.3'])"),
          }),
        )
        .describe("Net-to-pin connectivity list"),
    },
    withSandbox(
      "ecad_connect_nets",
      async (args: { kicadSexpr: string; connections: Array<{ netName: string; pins: string[] }> }) => {
        const { connectKiCadNets } = await loadKiCadExports();
        const result = connectKiCadNets(args.kicadSexpr, args.connections);
        return jsonToolResult({
          kicadSexpr: result.kicadSexpr,
          netsUpdated: result.netsUpdated,
          netCount: result.netsUpdated.length,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_set_outline",
    "Replace the Edge.Cuts board outline in a KiCad .kicad_pcb S-expression with a rectangle or custom polygon.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      widthMm: z.number().optional().describe("Rectangular board width in mm"),
      heightMm: z.number().optional().describe("Rectangular board height in mm"),
      originXMm: z.number().optional().describe("Origin X in mm (default: 0)"),
      originYMm: z.number().optional().describe("Origin Y in mm (default: 0)"),
      vertices: z
        .array(z.tuple([z.number(), z.number()]))
        .optional()
        .describe("Optional closed polygon vertices [x, y] in mm"),
    },
    withSandbox(
      "ecad_set_outline",
      async (args: {
        kicadSexpr: string;
        widthMm?: number | undefined;
        heightMm?: number | undefined;
        originXMm?: number | undefined;
        originYMm?: number | undefined;
        vertices?: [number, number][] | undefined;
      }) => {
        const { setKiCadBoardOutline } = await loadKiCadExports();
        const kicadSexpr = setKiCadBoardOutline(args.kicadSexpr, {
          ...(args.widthMm !== undefined ? { widthMm: args.widthMm } : {}),
          ...(args.heightMm !== undefined ? { heightMm: args.heightMm } : {}),
          ...(args.originXMm !== undefined ? { originXMm: args.originXMm } : {}),
          ...(args.originYMm !== undefined ? { originYMm: args.originYMm } : {}),
          ...(args.vertices !== undefined ? { vertices: args.vertices } : {}),
        });
        return jsonToolResult({ kicadSexpr });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_move_parts",
    "Move, rotate, or flip (F.Cu / B.Cu) footprints in a KiCad .kicad_pcb S-expression.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      moves: z
        .array(
          z.object({
            refDes: z.string().describe("Reference designator to move"),
            xMm: z.number().describe("Target X coordinate in mm"),
            yMm: z.number().describe("Target Y coordinate in mm"),
            rotationDeg: z.number().optional().describe("Optional new rotation angle in degrees"),
            layer: z.enum(["F.Cu", "B.Cu"]).optional().describe("Optional new board side ('F.Cu' or 'B.Cu')"),
          }),
        )
        .describe("Footprint move operations"),
    },
    withSandbox(
      "ecad_move_parts",
      async (args: {
        kicadSexpr: string;
        moves: Array<{
          refDes: string;
          xMm: number;
          yMm: number;
          rotationDeg?: number | undefined;
          layer?: "F.Cu" | "B.Cu" | undefined;
        }>;
      }) => {
        const { moveKiCadFootprint } = await loadKiCadExports();
        const cleanedMoves = args.moves.map((m) => ({
          refDes: m.refDes,
          xMm: m.xMm,
          yMm: m.yMm,
          ...(m.rotationDeg !== undefined ? { rotationDeg: m.rotationDeg } : {}),
          ...(m.layer !== undefined ? { layer: m.layer } : {}),
        }));
        const result = moveKiCadFootprint(args.kicadSexpr, cleanedMoves);
        return jsonToolResult({
          kicadSexpr: result.kicadSexpr,
          moved: result.moved,
          movedCount: result.moved.length,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_place_parts",
    "Run constraint-aware simulated-annealing auto-placement on a KiCad .kicad_pcb board, minimizing HPWL and eliminating overlaps.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      gridMm: z.number().optional().describe("Placement snap grid step in mm (default: 0.5)"),
      componentClearanceMm: z
        .number()
        .optional()
        .describe("Minimum courtyard-to-courtyard clearance in mm (default: 1.0)"),
      edgeMarginMm: z.number().optional().describe("Minimum clearance from board outline in mm (default: 2.0)"),
      edgeAnchors: z
        .record(z.string(), z.enum(["north", "south", "east", "west"]))
        .optional()
        .describe("Optional map of refDes to board edge anchor"),
      lockedComponents: z.array(z.string()).optional().describe("RefDes list to keep fixed during placement"),
      maxIterations: z.number().optional().describe("Maximum simulated annealing iterations (default: 400)"),
      seed: z.number().optional().describe("Deterministic PRNG seed"),
      preserveTraces: z.boolean().optional().describe("Preserve existing routed traces (default: false)"),
    },
    withSandbox(
      "ecad_place_parts",
      async (args: {
        kicadSexpr: string;
        gridMm?: number | undefined;
        componentClearanceMm?: number | undefined;
        edgeMarginMm?: number | undefined;
        edgeAnchors?: Record<string, "north" | "south" | "east" | "west"> | undefined;
        lockedComponents?: string[] | undefined;
        maxIterations?: number | undefined;
        seed?: number | undefined;
        preserveTraces?: boolean | undefined;
      }) => {
        const { autoplaceKiCadBoard } = await loadKiCadExports();
        const result = autoplaceKiCadBoard(args.kicadSexpr, {
          ...(args.gridMm !== undefined ? { gridMm: args.gridMm } : {}),
          ...(args.componentClearanceMm !== undefined ? { componentClearanceMm: args.componentClearanceMm } : {}),
          ...(args.edgeMarginMm !== undefined ? { edgeMarginMm: args.edgeMarginMm } : {}),
          ...(args.edgeAnchors !== undefined ? { edgeAnchors: args.edgeAnchors } : {}),
          ...(args.lockedComponents !== undefined ? { lockedComponents: args.lockedComponents } : {}),
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
          ...(args.preserveTraces !== undefined ? { preserveTraces: args.preserveTraces } : {}),
        });
        return jsonToolResult({
          kicadSexpr: result.kicadSexpr,
          placements: result.report.placements,
          initialHpwlMm: result.report.initialHpwlMm,
          finalHpwlMm: result.report.finalHpwlMm,
          hpwlReductionPct: result.report.hpwlReductionPct,
          overlapCount: result.report.overlapCount,
          outOfBoundsCount: result.report.outOfBoundsCount,
          keepoutViolations: result.report.keepoutViolations,
          iterations: result.report.iterations,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_pour_zones",
    "Add a copper pour zone covering the board outline and fill it using pourBoardCopperZones.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      netName: z.string().optional().describe("Target net name for copper pour (default: 'GND')"),
      layer: z.string().optional().describe("Target copper layer (default: 'B.Cu')"),
      clearanceMm: z.number().optional().describe("Zone clearance in mm (default: 0.25)"),
      minThicknessMm: z.number().optional().describe("Minimum copper web thickness in mm (default: 0.2)"),
      pourNow: z.boolean().optional().describe("Immediately compute filled polygons (default: true)"),
    },
    withSandbox(
      "ecad_pour_zones",
      async (args: {
        kicadSexpr: string;
        netName?: string | undefined;
        layer?: string | undefined;
        clearanceMm?: number | undefined;
        minThicknessMm?: number | undefined;
        pourNow?: boolean | undefined;
      }) => {
        const { addKiCadGroundPour } = await loadKiCadExports();
        const result = addKiCadGroundPour(args.kicadSexpr, {
          ...(args.netName !== undefined ? { netName: args.netName } : {}),
          ...(args.layer !== undefined ? { layer: args.layer } : {}),
          ...(args.clearanceMm !== undefined ? { clearanceMm: args.clearanceMm } : {}),
          ...(args.minThicknessMm !== undefined ? { minThicknessMm: args.minThicknessMm } : {}),
          ...(args.pourNow !== undefined ? { pourNow: args.pourNow } : {}),
        });
        return jsonToolResult({
          kicadSexpr: result.kicadSexpr,
          filledAreaMm2: result.filledAreaMm2,
          polygonCount: result.polygonCount,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_atopile_to_pcb",
    "Compile an Atopile (.ato) source or verified hardware block ID directly into a placed, autorouted, DRC-verified KiCad .kicad_pcb board.",
    {
      atoSource: z.string().optional().describe("Raw Atopile (.ato) source code"),
      blockId: z
        .string()
        .optional()
        .describe("Verified hardware block ID from ecad_search_parts (e.g. 'usb_c_power_5v', 'ldo_3v3_ams1117')"),
      entryModule: z.string().optional().describe("Optional entry module name inside the .ato file"),
      boardWidthMm: z.number().optional().describe("Target PCB width in mm"),
      boardHeightMm: z.number().optional().describe("Target PCB height in mm"),
      edgeMarginMm: z.number().optional().describe("Placement margin from board edge in mm"),
      autoroute: z.boolean().optional().describe("Run multi-layer autorouter after placement (default: true)"),
      clearanceMm: z.number().optional().describe("Routing/placement copper clearance in mm"),
      seed: z.number().optional().describe("Deterministic placement seed"),
    },
    withSandbox(
      "ecad_atopile_to_pcb",
      async (args: {
        atoSource?: string | undefined;
        blockId?: string | undefined;
        entryModule?: string | undefined;
        boardWidthMm?: number | undefined;
        boardHeightMm?: number | undefined;
        edgeMarginMm?: number | undefined;
        autoroute?: boolean | undefined;
        clearanceMm?: number | undefined;
        seed?: number | undefined;
      }) => {
        const [{ getHardwareBlock, compileAtopileToPcb }, { exportToKiCadPcb }] = await Promise.all([
          loadAtopileExports(),
          loadKiCadExports(),
        ]);

        let source = args.atoSource?.trim();
        let resolvedBlockName: string | undefined;
        if (!source && args.blockId) {
          const block = getHardwareBlock(args.blockId);
          if (!block) {
            throw new Error(
              `Unknown hardware block ID '${args.blockId}'. Use ecad_search_parts to list available blocks.`,
            );
          }
          source = block.atoSource;
          resolvedBlockName = block.name;
        }
        if (!source) {
          throw new Error("Either 'atoSource' or 'blockId' must be provided to ecad_atopile_to_pcb.");
        }

        const compiled = compileAtopileToPcb(source, {
          ...(args.entryModule !== undefined ? { entryModule: args.entryModule } : {}),
          ...(args.boardWidthMm !== undefined ? { boardWidthMm: args.boardWidthMm } : {}),
          ...(args.boardHeightMm !== undefined ? { boardHeightMm: args.boardHeightMm } : {}),
          ...(args.edgeMarginMm !== undefined ? { edgeMarginMm: args.edgeMarginMm } : {}),
          ...(args.autoroute !== undefined ? { autoroute: args.autoroute } : {}),
          ...(args.clearanceMm !== undefined ? { clearanceMm: args.clearanceMm } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
        });

        const kicadSexpr = exportToKiCadPcb(compiled.layout);
        const drcSummary = {
          passed: compiled.drcReport.violations.length === 0,
          totalChecks: compiled.drcReport.totalChecks,
          violationCount: compiled.drcReport.violations.length,
        };
        const session = upsertEcadBoardSession(ctx, {
          name: compiled.elaboration.entryModule ?? args.blockId ?? "atopile-board",
          kicadPcb: kicadSexpr,
          drcSummary,
        });

        return jsonToolResult({
          boardId: session.id,
          kicadSexpr,
          ...(args.blockId !== undefined ? { blockId: args.blockId } : {}),
          ...(resolvedBlockName !== undefined ? { blockName: resolvedBlockName } : {}),
          entryModule: compiled.elaboration.entryModule,
          componentCount: compiled.layout.netlist.components.length,
          netCount: compiled.layout.netlist.nets.length,
          padCount: compiled.layout.pads.length,
          traceCount: compiled.layout.traces.length,
          viaCount: compiled.layout.vias.length,
          placementReport: {
            initialHpwlMm: compiled.placementReport.initialHpwlMm,
            finalHpwlMm: compiled.placementReport.finalHpwlMm,
            overlapCount: compiled.placementReport.overlapCount,
          },
          ...(compiled.routeReport !== undefined ? { routeReport: compiled.routeReport } : {}),
          drcReport: drcSummary,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_generate_enclosure",
    "Generate a parametric 3D mechanical enclosure (with standoffs, optional lid, auto-detected port cutouts, clearance report, and ISO STEP models) from a KiCad .kicad_pcb board.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      name: z.string().optional().describe("Enclosure assembly name"),
      wallThicknessMm: z.number().optional().describe("Enclosure wall thickness in mm (default: 2.0)"),
      xyClearanceMm: z.number().optional().describe("Internal XY clearance around PCB in mm (default: 1.5)"),
      bottomClearanceMm: z.number().optional().describe("Bottom cavity standoff clearance in mm (default: 3.0)"),
      topHeadroomMm: z.number().optional().describe("Extra headroom above tallest top component in mm (default: 2.0)"),
      includeLid: z.boolean().optional().describe("Generate matching top lid (default: true)"),
      includeStandoffs: z.boolean().optional().describe("Generate PCB mounting standoffs (default: true)"),
      autoPortCutouts: z.boolean().optional().describe("Auto-detect connector port cutouts (default: true)"),
      boardThicknessMm: z.number().optional().describe("Override PCB substrate thickness in mm"),
    },
    withSandbox(
      "ecad_generate_enclosure",
      async (args: {
        kicadSexpr: string;
        name?: string | undefined;
        wallThicknessMm?: number | undefined;
        xyClearanceMm?: number | undefined;
        bottomClearanceMm?: number | undefined;
        topHeadroomMm?: number | undefined;
        includeLid?: boolean | undefined;
        includeStandoffs?: boolean | undefined;
        autoPortCutouts?: boolean | undefined;
        boardThicknessMm?: number | undefined;
      }) => {
        const [{ parseKiCadBoard, kicadBoardToPcbLayout }, { generatePcbEnclosure }] = await Promise.all([
          loadKiCadExports(),
          loadEdaExports(),
        ]);

        const board = parseKiCadBoard(args.kicadSexpr);
        const layout = kicadBoardToPcbLayout(board);
        const enc = generatePcbEnclosure(layout, {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.wallThicknessMm !== undefined ? { wallThicknessMm: args.wallThicknessMm } : {}),
          ...(args.xyClearanceMm !== undefined ? { xyClearanceMm: args.xyClearanceMm } : {}),
          ...(args.bottomClearanceMm !== undefined ? { bottomClearanceMm: args.bottomClearanceMm } : {}),
          ...(args.topHeadroomMm !== undefined ? { topHeadroomMm: args.topHeadroomMm } : {}),
          ...(args.includeLid !== undefined ? { includeLid: args.includeLid } : {}),
          ...(args.includeStandoffs !== undefined ? { includeStandoffs: args.includeStandoffs } : {}),
          ...(args.autoPortCutouts !== undefined ? { autoPortCutouts: args.autoPortCutouts } : {}),
          ...(args.boardThicknessMm !== undefined ? { boardThicknessMm: args.boardThicknessMm } : {}),
        });

        return jsonToolResult({
          dimensions: enc.dimensionsMm,
          cutouts: enc.cutouts,
          standoffs: enc.standoffs,
          clearanceReport: enc.clearanceReport,
          stepEnclosure: enc.stepEnclosure,
          stepCombined: enc.stepCombined,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_fab_quote",
    "Estimate multi-vendor PCB fabrication and optional SMT assembly quotes (JLCPCB, PCBWay, OSH Park) for a KiCad .kicad_pcb board.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      quantity: z.number().optional().describe("Board quantity (default: 5)"),
      surfaceFinish: z.enum(["HASL", "LEAD_FREE_HASL", "ENIG"]).optional().describe("Surface finish (default: 'HASL')"),
      thicknessMm: z.number().optional().describe("PCB thickness in mm (default: 1.6)"),
      solderMaskColor: z.string().optional().describe("Solder mask color (default: 'green')"),
      assembleSmt: z.boolean().optional().describe("Include SMT assembly & BOM cost estimate (default: false)"),
      vendors: z
        .array(z.enum(["jlcpcb", "pcbway", "oshpark"]))
        .optional()
        .describe("Vendors to quote (default: ['jlcpcb', 'pcbway', 'oshpark'])"),
    },
    withSandbox(
      "ecad_fab_quote",
      async (args: {
        kicadSexpr: string;
        quantity?: number | undefined;
        surfaceFinish?: "HASL" | "LEAD_FREE_HASL" | "ENIG" | undefined;
        thicknessMm?: number | undefined;
        solderMaskColor?: string | undefined;
        assembleSmt?: boolean | undefined;
        vendors?: Array<"jlcpcb" | "pcbway" | "oshpark"> | undefined;
      }) => {
        const { estimateFabQuote } = await loadKiCadExports();
        const quote = await estimateFabQuote(args.kicadSexpr, {
          ...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
          ...(args.surfaceFinish !== undefined ? { surfaceFinish: args.surfaceFinish } : {}),
          ...(args.thicknessMm !== undefined ? { thicknessMm: args.thicknessMm } : {}),
          ...(args.solderMaskColor !== undefined ? { solderMaskColor: args.solderMaskColor } : {}),
          ...(args.assembleSmt !== undefined ? { assembleSmt: args.assembleSmt } : {}),
          ...(args.vendors !== undefined ? { vendors: args.vendors } : {}),
        });
        return jsonToolResult(quote as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_parse_datasheet",
    "Extract IC MPN, package footprint, supply voltage, pin roles, and recommended decoupling/pull-up passives from datasheet text.",
    {
      datasheetText: z.string().describe("Raw IC datasheet specification or pinout table text"),
    },
    withSandbox(
      "ecad_parse_datasheet",
      async (args: { datasheetText: string }) => {
        const { parseDatasheetSpec } = await loadKiCadExports();
        const spec = parseDatasheetSpec(args.datasheetText);
        return jsonToolResult(spec as Record<string, unknown>);
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_synthesize_board",
    "Synthesize a complete KiCad schematic (.kicad_sch), placed/routed/poured PCB (.kicad_pcb), BOM, DRC report, optional 3D STEP enclosure, and fab quote from a natural-language prompt and optional datasheet texts.",
    {
      prompt: z
        .string()
        .describe(
          "Natural-language hardware specification (e.g. '40x25mm USB-C board with 3.3V LDO, status LED, and 4-pin header')",
        ),
      datasheetTexts: z.array(z.string()).optional().describe("Optional datasheet text excerpts to incorporate"),
      boardName: z.string().optional().describe("Optional board name"),
      includeEnclosure: z.boolean().optional().describe("Generate parametric 3D STEP enclosure (default: true)"),
      includeQuote: z.boolean().optional().describe("Generate multi-vendor fabrication quote (default: true)"),
      seed: z.number().optional().describe("Deterministic placement seed"),
    },
    withSandbox(
      "ecad_synthesize_board",
      async (args: {
        prompt: string;
        datasheetTexts?: string[] | undefined;
        boardName?: string | undefined;
        includeEnclosure?: boolean | undefined;
        includeQuote?: boolean | undefined;
        seed?: number | undefined;
      }) => {
        const { synthesizeBoardFromPrompt } = await loadKiCadExports();
        const result = await synthesizeBoardFromPrompt({
          prompt: args.prompt,
          ...(args.datasheetTexts !== undefined ? { datasheetTexts: args.datasheetTexts } : {}),
          ...(args.boardName !== undefined ? { boardName: args.boardName } : {}),
          ...(args.includeEnclosure !== undefined ? { includeEnclosure: args.includeEnclosure } : {}),
          ...(args.includeQuote !== undefined ? { includeQuote: args.includeQuote } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
        });
        const session = upsertEcadBoardSession(ctx, {
          name: result.boardName,
          kicadPcb: result.kicadPcb,
          kicadSch: result.kicadSch,
          drcSummary: result.drcReport,
          bomSummary: result.bom,
        });
        return jsonToolResult({ boardId: session.id, ...result });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_local_kicad_sync",
    "Compute KiCad before/after diff cards, generate a native KiCad ActionPlugin Python script, or manage local KiCad project open/stage/apply/rollback/check/export workflows.",
    {
      action: z
        .enum(["diff_card", "plugin_script", "open", "stage", "apply", "rollback", "check", "export"])
        .describe("Sync action to execute"),
      beforeSexpr: z.string().optional().describe("Original .kicad_pcb text (for action='diff_card')"),
      afterSexpr: z.string().optional().describe("Proposed .kicad_pcb text (for action='diff_card')"),
      includeDrc: z.boolean().optional().describe("Include DRC delta in diff card"),
      serverUrl: z.string().optional().describe("ModelScript HTTP/MCP bridge URL (for action='plugin_script')"),
      pluginName: z.string().optional().describe("KiCad plugin name (for action='plugin_script')"),
      projectDir: z.string().optional().describe("Local KiCad project directory path"),
      proposedPcbSexpr: z.string().optional().describe("Proposed .kicad_pcb text (for 'stage' / 'apply')"),
      outDir: z.string().optional().describe("Output directory (for action='export')"),
    },
    withSandbox(
      "ecad_local_kicad_sync",
      async (args: {
        action: "diff_card" | "plugin_script" | "open" | "stage" | "apply" | "rollback" | "check" | "export";
        beforeSexpr?: string | undefined;
        afterSexpr?: string | undefined;
        includeDrc?: boolean | undefined;
        serverUrl?: string | undefined;
        pluginName?: string | undefined;
        projectDir?: string | undefined;
        proposedPcbSexpr?: string | undefined;
        outDir?: string | undefined;
      }) => {
        const { computeKiCadDiffCard, generateKiCadActionPluginPy, KiCadLocalProjectManager } =
          await loadKiCadExports();

        if (args.action === "diff_card") {
          const card = computeKiCadDiffCard(args.beforeSexpr ?? "", args.afterSexpr ?? "", {
            ...(args.includeDrc !== undefined ? { includeDrc: args.includeDrc } : {}),
          });
          return jsonToolResult(card as Record<string, unknown>);
        }
        if (args.action === "plugin_script") {
          const pythonScript = generateKiCadActionPluginPy({
            ...(args.serverUrl !== undefined ? { serverUrl: args.serverUrl } : {}),
            ...(args.pluginName !== undefined ? { pluginName: args.pluginName } : {}),
          });
          return jsonToolResult({ pythonScript });
        }

        if (!args.projectDir) {
          throw new Error(`projectDir is required for action '${args.action}'.`);
        }
        const manager = new KiCadLocalProjectManager({ projectDir: args.projectDir });
        switch (args.action) {
          case "open":
            return jsonToolResult((await manager.openProject()) as Record<string, unknown>);
          case "stage":
            if (!args.proposedPcbSexpr) throw new Error("proposedPcbSexpr is required for action 'stage'.");
            return jsonToolResult((await manager.stageDiff(args.proposedPcbSexpr)) as Record<string, unknown>);
          case "apply":
            if (!args.proposedPcbSexpr) throw new Error("proposedPcbSexpr is required for action 'apply'.");
            return jsonToolResult((await manager.applyDiffCard(args.proposedPcbSexpr)) as Record<string, unknown>);
          case "rollback":
            return jsonToolResult((await manager.rollbackLastChange()) as Record<string, unknown>);
          case "check":
            return jsonToolResult((await manager.runLocalChecks()) as Record<string, unknown>);
          case "export":
            return jsonToolResult((await manager.exportLocalArtifacts(args.outDir)) as Record<string, unknown>);
        }
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_pcb_collab",
    "Run multiplayer CRDT PCB collaboration operations (merge peer ops, move components, add tracks/vias/pinned comments, create Time Machine snapshots) and export converged KiCad .kicad_pcb.",
    {
      kicadSexpr: z.string().describe("Base KiCad .kicad_pcb S-expression source"),
      peerId: z.string().optional().describe("Local peer identifier (default: 'agent-peer')"),
      remoteOps: z.array(z.record(z.string(), z.unknown())).optional().describe("Remote CRDT ops to merge"),
      moveComponent: z
        .object({ refDes: z.string(), xMm: z.number(), yMm: z.number(), angleDeg: z.number().optional() })
        .optional()
        .describe("Optional component move op"),
      comment: z
        .object({
          author: z.string(),
          xMm: z.number(),
          yMm: z.number(),
          layer: z.string(),
          refDes: z.string().optional(),
          text: z.string(),
        })
        .optional()
        .describe("Optional pinned board comment"),
      snapshotLabel: z.string().optional().describe("Optional Time Machine snapshot label"),
    },
    withSandbox(
      "ecad_pcb_collab",
      async (args: {
        kicadSexpr: string;
        peerId?: string | undefined;
        remoteOps?: Record<string, unknown>[] | undefined;
        moveComponent?: { refDes: string; xMm: number; yMm: number; angleDeg?: number | undefined } | undefined;
        comment?:
          | {
              author: string;
              xMm: number;
              yMm: number;
              layer: string;
              refDes?: string | undefined;
              text: string;
            }
          | undefined;
        snapshotLabel?: string | undefined;
      }) => {
        const [{ parseKiCadBoard, kicadBoardToPcbLayout, exportToKiCadPcb }, { PcbCollabSession }] = await Promise.all([
          loadKiCadExports(),
          loadEdaExports(),
        ]);
        const baseLayout = kicadBoardToPcbLayout(parseKiCadBoard(args.kicadSexpr));
        const session = new PcbCollabSession(baseLayout, args.peerId ?? "agent-peer");
        const mergeResult = args.remoteOps ? session.mergeRemoteOps(args.remoteOps) : { applied: 0, ignored: 0 };
        if (args.moveComponent) {
          session.moveComponent(
            args.moveComponent.refDes,
            args.moveComponent.xMm,
            args.moveComponent.yMm,
            args.moveComponent.angleDeg,
          );
        }
        if (args.comment) {
          session.addComment({
            author: args.comment.author,
            xMm: args.comment.xMm,
            yMm: args.comment.yMm,
            layer: args.comment.layer,
            text: args.comment.text,
            ...(args.comment.refDes !== undefined ? { refDes: args.comment.refDes } : {}),
          });
        }
        if (args.snapshotLabel) {
          session.createSnapshot(args.snapshotLabel);
        }
        const convergedLayout = session.getLayout();
        return jsonToolResult({
          mergeResult,
          kicadSexpr: exportToKiCadPcb(convergedLayout),
          comments: session.getComments(),
          snapshots: session.listSnapshots(),
          exportedOps: session.exportOpsSince(0),
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_simulate_firmware",
    "Simulate an Arduino/C-subset firmware sketch directly against a KiCad PCBLayout's MCU, LEDs, buttons, virtual 128x64 OLED, and net waveforms (returning VCD).",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      sketchSource: z.string().describe("Arduino/C-subset sketch source (setup()/loop())"),
      durationMs: z.number().optional().describe("Simulation duration in ms (default: 50)"),
      buttonStates: z
        .record(z.string(), z.boolean())
        .optional()
        .describe("Initial virtual button states keyed by refDes (e.g. { 'SW1': true })"),
    },
    withSandbox(
      "ecad_simulate_firmware",
      async (args: {
        kicadSexpr: string;
        sketchSource: string;
        durationMs?: number | undefined;
        buttonStates?: Record<string, boolean> | undefined;
      }) => {
        const [{ parseKiCadBoard, kicadBoardToPcbLayout }, { McuFirmwareSimulator }] = await Promise.all([
          loadKiCadExports(),
          loadEdaExports(),
        ]);
        const layout = kicadBoardToPcbLayout(parseKiCadBoard(args.kicadSexpr));
        const sim = new McuFirmwareSimulator(layout);
        sim.loadArduinoSketch(args.sketchSource);
        if (args.buttonStates) {
          for (const [refDes, pressed] of Object.entries(args.buttonStates)) {
            sim.setButtonState(refDes, pressed);
          }
        }
        const result = sim.runForMs(args.durationMs ?? 50);
        return jsonToolResult({
          tick: result.tick,
          timeUs: result.timeUs,
          leds: result.leds,
          buttons: result.buttons,
          serialOutput: result.serialOutput,
          oledTextLines: result.oled?.textLines ?? [],
          netStates: result.netStates,
          vcd: sim.exportVcd(),
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_atopile_incremental_eco",
    "Apply an incremental Engineering Change Order (ECO) from updated .ato source onto an existing .kicad_pcb, preserving existing placements & traces while placing/routing new components and exporting updated .kicad_sch and .kicad_pcb.",
    {
      previousKicadSexpr: z.string().describe("Existing KiCad .kicad_pcb S-expression to preserve"),
      atoSource: z.string().describe("Updated Atopile (.ato) source code"),
      entryModule: z.string().optional().describe("Optional entry module name"),
      autoroute: z.boolean().optional().describe("Autoroute newly added/modified nets (default: true)"),
      seed: z.number().optional().describe("Deterministic placement seed"),
    },
    withSandbox(
      "ecad_atopile_incremental_eco",
      async (args: {
        previousKicadSexpr: string;
        atoSource: string;
        entryModule?: string | undefined;
        autoroute?: boolean | undefined;
        seed?: number | undefined;
      }) => {
        const [
          { parseKiCadBoard, kicadBoardToPcbLayout, exportToKiCadPcb, atopileSchematicToKiCadSch },
          { applyIncrementalAtopileEco, compileAtopileToSchematicModel },
        ] = await Promise.all([loadKiCadExports(), loadAtopileExports()]);

        const prevLayout = kicadBoardToPcbLayout(parseKiCadBoard(args.previousKicadSexpr));
        const eco = applyIncrementalAtopileEco(prevLayout, args.atoSource, {
          ...(args.entryModule !== undefined ? { entryModule: args.entryModule } : {}),
          ...(args.autoroute !== undefined ? { autoroute: args.autoroute } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
        });
        const schModel = compileAtopileToSchematicModel(args.atoSource, {
          ...(args.entryModule !== undefined ? { entryModule: args.entryModule } : {}),
        });

        return jsonToolResult({
          kicadSexpr: exportToKiCadPcb(eco.layout),
          kicadSch: atopileSchematicToKiCadSch(schModel),
          ecoSummary: eco.ecoSummary,
          drcReport: eco.drcReport,
        });
      },
      () => ctx.sandboxLimits,
    ),
  );

  server.tool(
    "ecad_fab_order",
    "Build a turnkey PCB fabrication/SMT assembly order payload (Gerbers, Excellon, BOM, CPL, quote) for JLCPCB, PCBWay, or MacroFab and run a dry-run validation or live submission.",
    {
      kicadSexpr: z.string().describe("KiCad .kicad_pcb S-expression source"),
      vendor: z.enum(["jlcpcb", "pcbway", "macrofab"]).describe("Target fab/assembly vendor"),
      quantity: z.number().optional().describe("Board quantity (default: 5)"),
      surfaceFinish: z.enum(["HASL", "LEAD_FREE_HASL", "ENIG"]).optional().describe("Surface finish"),
      assembleSmt: z.boolean().optional().describe("Include SMT assembly (default: true)"),
      dryRun: z.boolean().optional().describe("Preview/validate order without live submission (default: true)"),
      shippingAddress: z
        .object({ name: z.string(), country: z.string(), city: z.string().optional() })
        .optional()
        .describe("Optional shipping recipient"),
    },
    withSandbox(
      "ecad_fab_order",
      async (args: {
        kicadSexpr: string;
        vendor: "jlcpcb" | "pcbway" | "macrofab";
        quantity?: number | undefined;
        surfaceFinish?: "HASL" | "LEAD_FREE_HASL" | "ENIG" | undefined;
        assembleSmt?: boolean | undefined;
        dryRun?: boolean | undefined;
        shippingAddress?: { name: string; country: string; city?: string | undefined } | undefined;
      }) => {
        const { buildFabOrderPayload, submitFabOrder } = await loadKiCadExports();
        const payload = await buildFabOrderPayload(args.kicadSexpr, {
          vendor: args.vendor,
          ...(args.quantity !== undefined ? { quantity: args.quantity } : {}),
          ...(args.surfaceFinish !== undefined ? { surfaceFinish: args.surfaceFinish } : {}),
          ...(args.assembleSmt !== undefined ? { assembleSmt: args.assembleSmt } : {}),
          ...(args.shippingAddress !== undefined
            ? {
                shippingAddress: {
                  name: args.shippingAddress.name,
                  country: args.shippingAddress.country,
                  ...(args.shippingAddress.city !== undefined ? { city: args.shippingAddress.city } : {}),
                },
              }
            : {}),
        });
        const submission = await submitFabOrder(payload, {
          dryRun: args.dryRun ?? true,
        });
        return jsonToolResult({ payload, submission });
      },
      () => ctx.sandboxLimits,
    ),
  );
}

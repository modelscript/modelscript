// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parseKiCadBoard } from "@modelscript/kicad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerConstructiveEcadTools } from "../src/tools/ecad-constructive-tools.js";
import type { ServerContext } from "../src/types.js";

interface ToolResponse {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

type ToolHandler = (args: unknown) => Promise<ToolResponse>;

function createMockMcpServer(): {
  server: McpServer;
  tools: Map<string, { description: string; schema: unknown; handler: ToolHandler }>;
} {
  const tools = new Map<string, { description: string; schema: unknown; handler: ToolHandler }>();
  const server = {
    tool(name: string, description: string, schema: unknown, handler: ToolHandler) {
      tools.set(name, { description, schema, handler });
      return { name };
    },
  } as unknown as McpServer;
  return { server, tools };
}

function parseToolJson<T>(res: ToolResponse, toolName: string): T {
  assert.ok(!res.isError, `${toolName} returned an error: ${res.content[0]?.text ?? "(empty)"}`);
  const text = res.content[0]?.text;
  assert.ok(text, `${toolName} returned empty text content`);
  return JSON.parse(text) as T;
}

const CUSTOM_ATO_SOURCE = `module SimpleDivider:
    signal vcc
    signal vout
    signal gnd

    r_top = new Resistor
    r_bot = new Resistor
    c_filt = new Capacitor

    r_top.resistance = 10kohm +/- 1%
    r_top.footprint = "0603"
    r_bot.resistance = 10kohm +/- 1%
    r_bot.footprint = "0603"
    c_filt.capacitance = 100nF +/- 10%
    c_filt.footprint = "0402"

    vcc ~> r_top ~> vout
    vout ~> r_bot ~> gnd
    vout ~> c_filt ~> gnd
`;

const EXPECTED_TOOL_NAMES = [
  "ecad_search_parts",
  "ecad_create_board",
  "ecad_add_parts",
  "ecad_connect_nets",
  "ecad_set_outline",
  "ecad_move_parts",
  "ecad_place_parts",
  "ecad_pour_zones",
  "ecad_atopile_to_pcb",
  "ecad_generate_enclosure",
  "ecad_fab_quote",
  "ecad_parse_datasheet",
  "ecad_synthesize_board",
  "ecad_local_kicad_sync",
  "ecad_pcb_collab",
  "ecad_simulate_firmware",
  "ecad_atopile_incremental_eco",
  "ecad_fab_order",
] as const;

describe("Constructive ECAD MCP Tools", () => {
  const ctx: ServerContext = { current: null };
  const { server, tools } = createMockMcpServer();
  registerConstructiveEcadTools(server, ctx);

  it("registers all 18 constructive ECAD tools", () => {
    for (const name of EXPECTED_TOOL_NAMES) {
      assert.ok(tools.has(name), `Expected tool '${name}' to be registered`);
    }
  });

  it("Flow 1: search_parts -> create_board -> add_parts -> connect_nets -> set_outline -> move_parts -> place_parts -> pour_zones -> generate_enclosure -> fab_quote", async () => {
    // 1. ecad_search_parts
    const searchRes = await tools.get("ecad_search_parts")!.handler({ query: "10k 0603" });
    const searchPayload = parseToolJson<{
      parts: unknown[];
      blocks: unknown[];
      partCount: number;
      blockCount: number;
    }>(searchRes, "ecad_search_parts");
    assert.ok(searchPayload.partCount > 0, "Expected matching 10k 0603 parts");

    const blockSearchRes = await tools.get("ecad_search_parts")!.handler({
      query: "usb",
      category: "power",
    });
    const blockSearchPayload = parseToolJson<{
      blocks: Array<{ id: string }>;
      blockCount: number;
    }>(blockSearchRes, "ecad_search_parts");
    assert.ok(blockSearchPayload.blockCount > 0, "Expected matching USB power hardware block");

    // 2. ecad_create_board
    const createRes = await tools.get("ecad_create_board")!.handler({
      widthMm: 60,
      heightMm: 40,
      layers: 2,
      thicknessMm: 1.6,
      boardName: "SensorCarrier",
    });
    const createPayload = parseToolJson<{ kicadSexpr: string; layers: number }>(createRes, "ecad_create_board");
    assert.strictEqual(createPayload.layers, 2);
    const createdBoard = parseKiCadBoard(createPayload.kicadSexpr);
    assert.strictEqual(createdBoard.outline.length, 4);

    // 3. ecad_add_parts
    const addRes = await tools.get("ecad_add_parts")!.handler({
      kicadSexpr: createPayload.kicadSexpr,
      parts: [
        { refDes: "U1", footprint: "SOIC-8", value: "LM358", xMm: 25, yMm: 20 },
        { refDes: "R1", footprint: "0603", value: "10k", mpn: "RC0603FR-0710KL", xMm: 15, yMm: 15 },
        { refDes: "C1", footprint: "0805", value: "100nF", xMm: 15, yMm: 25 },
        { refDes: "J1", footprint: "USB-C", value: "USB_C", xMm: 6, yMm: 20 },
        { refDes: "H1", footprint: "MountingHole_M3", value: "M3", xMm: 4, yMm: 4 },
        { refDes: "SW1", footprint: "SW_Push", value: "RESET", xMm: 45, yMm: 20 },
      ],
    });
    const addPayload = parseToolJson<{ kicadSexpr: string; added: string[]; addedCount: number }>(
      addRes,
      "ecad_add_parts",
    );
    assert.strictEqual(addPayload.addedCount, 6);
    assert.deepStrictEqual(addPayload.added, ["U1", "R1", "C1", "J1", "H1", "SW1"]);

    // 4. ecad_connect_nets
    const connectRes = await tools.get("ecad_connect_nets")!.handler({
      kicadSexpr: addPayload.kicadSexpr,
      connections: [
        { netName: "VCC_3V3", pins: ["U1.8", "R1.1", "C1.1", "J1.2"] },
        { netName: "GND", pins: ["U1.4", "R1.2", "C1.2", "J1.1", "SW1.1"] },
        { netName: "BTN_RST", pins: ["U1.2", "SW1.2"] },
      ],
    });
    const connectPayload = parseToolJson<{ kicadSexpr: string; netsUpdated: string[]; netCount: number }>(
      connectRes,
      "ecad_connect_nets",
    );
    assert.strictEqual(connectPayload.netCount, 3);
    const connectedBoard = parseKiCadBoard(connectPayload.kicadSexpr);
    assert.strictEqual(connectedBoard.footprints.find((f) => f.refDes === "R1")?.pads[0]?.netName, "VCC_3V3");

    // 5. ecad_set_outline
    const outlineRes = await tools.get("ecad_set_outline")!.handler({
      kicadSexpr: connectPayload.kicadSexpr,
      widthMm: 70,
      heightMm: 50,
      originXMm: 0,
      originYMm: 0,
    });
    const outlinePayload = parseToolJson<{ kicadSexpr: string }>(outlineRes, "ecad_set_outline");
    const outlinedBoard = parseKiCadBoard(outlinePayload.kicadSexpr);
    assert.strictEqual(Math.max(...outlinedBoard.outline.map((p) => p[0])), 70);
    assert.strictEqual(Math.max(...outlinedBoard.outline.map((p) => p[1])), 50);

    // 6. ecad_move_parts
    const moveRes = await tools.get("ecad_move_parts")!.handler({
      kicadSexpr: outlinePayload.kicadSexpr,
      moves: [
        { refDes: "H1", xMm: 5, yMm: 5 },
        { refDes: "R1", xMm: 28, yMm: 22, rotationDeg: 90 },
      ],
    });
    const movePayload = parseToolJson<{ kicadSexpr: string; moved: string[]; movedCount: number }>(
      moveRes,
      "ecad_move_parts",
    );
    assert.strictEqual(movePayload.movedCount, 2);
    const movedBoard = parseKiCadBoard(movePayload.kicadSexpr);
    assert.deepStrictEqual(movedBoard.footprints.find((f) => f.refDes === "H1")?.at, [5, 5]);
    assert.strictEqual(movedBoard.footprints.find((f) => f.refDes === "R1")?.rotation, 90);

    // 7. ecad_place_parts
    const placeRes = await tools.get("ecad_place_parts")!.handler({
      kicadSexpr: movePayload.kicadSexpr,
      lockedComponents: ["H1"],
      seed: 42,
      maxIterations: 200,
    });
    const placePayload = parseToolJson<{
      kicadSexpr: string;
      placements: Array<{ name: string; x: number; y: number }>;
      overlapCount: number;
      outOfBoundsCount: number;
    }>(placeRes, "ecad_place_parts");
    assert.strictEqual(placePayload.placements.length, 6);
    assert.strictEqual(placePayload.overlapCount, 0);
    assert.strictEqual(placePayload.outOfBoundsCount, 0);

    // 8. ecad_pour_zones
    const pourRes = await tools.get("ecad_pour_zones")!.handler({
      kicadSexpr: placePayload.kicadSexpr,
      netName: "GND",
      layer: "B.Cu",
      clearanceMm: 0.25,
      pourNow: true,
    });
    const pourPayload = parseToolJson<{
      kicadSexpr: string;
      filledAreaMm2: number;
      polygonCount: number;
    }>(pourRes, "ecad_pour_zones");
    assert.ok(
      pourPayload.filledAreaMm2 > 500,
      `Expected poured copper area > 500 mm^2, got ${pourPayload.filledAreaMm2}`,
    );
    assert.ok(pourPayload.polygonCount >= 1);

    // 9. ecad_generate_enclosure
    const encRes = await tools.get("ecad_generate_enclosure")!.handler({
      kicadSexpr: pourPayload.kicadSexpr,
      name: "SensorCarrierEnclosure",
      includeLid: true,
      autoPortCutouts: true,
    });
    const encPayload = parseToolJson<{
      dimensions: { outerWidth: number; outerLength: number; outerHeight: number; boardWidth: number };
      cutouts: Array<{ refDes: string }>;
      standoffs: unknown[];
      clearanceReport: { isCompliant: boolean };
      stepEnclosure: string;
      stepCombined: string;
    }>(encRes, "ecad_generate_enclosure");
    assert.ok(encPayload.dimensions.outerWidth > encPayload.dimensions.boardWidth);
    assert.ok(encPayload.cutouts.length >= 1, "Expected auto-detected port cutout for USB-C / SW_Push");
    assert.ok(encPayload.standoffs.length >= 1);
    assert.strictEqual(encPayload.clearanceReport.isCompliant, true);
    assert.ok(encPayload.stepEnclosure.includes("ISO-10303-21;"));
    assert.ok(encPayload.stepCombined.includes("ISO-10303-21;"));

    // 10. ecad_fab_quote
    const quoteRes = await tools.get("ecad_fab_quote")!.handler({
      kicadSexpr: pourPayload.kicadSexpr,
      quantity: 10,
      surfaceFinish: "ENIG",
      assembleSmt: true,
    });
    const quotePayload = parseToolJson<{
      boardWidthMm: number;
      boardHeightMm: number;
      quantity: number;
      quotes: Array<{ vendor: string; totalCostUsd: number }>;
      cheapestVendor: string | null;
      fastestVendor: string | null;
    }>(quoteRes, "ecad_fab_quote");
    assert.strictEqual(quotePayload.quantity, 10);
    assert.strictEqual(quotePayload.quotes.length, 3);
    assert.ok(quotePayload.cheapestVendor !== null);
    assert.ok(quotePayload.fastestVendor !== null);
  });

  it("Flow 2: ecad_atopile_to_pcb (blockId & custom atoSource) -> ecad_generate_enclosure", async () => {
    // 1. From verified blockId
    const blockRes = await tools.get("ecad_atopile_to_pcb")!.handler({
      blockId: "usb_c_power_5v",
      boardWidthMm: 50,
      boardHeightMm: 35,
      autoroute: true,
    });
    const blockPayload = parseToolJson<{
      kicadSexpr: string;
      blockId: string;
      componentCount: number;
      netCount: number;
      drcReport: { passed: boolean };
    }>(blockRes, "ecad_atopile_to_pcb");
    assert.strictEqual(blockPayload.blockId, "usb_c_power_5v");
    assert.ok(blockPayload.componentCount >= 5);
    assert.ok(blockPayload.netCount >= 2);
    const parsedBlockPcb = parseKiCadBoard(blockPayload.kicadSexpr);
    assert.ok(parsedBlockPcb.footprints.length >= 5);

    const encBlockRes = await tools.get("ecad_generate_enclosure")!.handler({
      kicadSexpr: blockPayload.kicadSexpr,
      name: "UsbCPowerBox",
    });
    const encBlockPayload = parseToolJson<{
      clearanceReport: { isCompliant: boolean };
      stepCombined: string;
    }>(encBlockRes, "ecad_generate_enclosure");
    assert.strictEqual(encBlockPayload.clearanceReport.isCompliant, true);
    assert.ok(encBlockPayload.stepCombined.includes("MANIFOLD_SOLID_BREP"));

    // 2. From custom atoSource
    const customRes = await tools.get("ecad_atopile_to_pcb")!.handler({
      atoSource: CUSTOM_ATO_SOURCE,
      boardWidthMm: 40,
      boardHeightMm: 30,
      autoroute: true,
    });
    const customPayload = parseToolJson<{
      kicadSexpr: string;
      entryModule: string;
      componentCount: number;
      netCount: number;
    }>(customRes, "ecad_atopile_to_pcb");
    assert.strictEqual(customPayload.entryModule, "SimpleDivider");
    assert.strictEqual(customPayload.componentCount, 3);
    assert.ok(customPayload.netCount >= 3);

    const encCustomRes = await tools.get("ecad_generate_enclosure")!.handler({
      kicadSexpr: customPayload.kicadSexpr,
      name: "DividerBox",
    });
    const encCustomPayload = parseToolJson<{
      dimensions: { outerWidth: number; outerLength: number };
      stepEnclosure: string;
    }>(encCustomRes, "ecad_generate_enclosure");
    assert.ok(encCustomPayload.dimensions.outerWidth >= 40);
    assert.ok(encCustomPayload.stepEnclosure.includes("ISO-10303-21;"));
  });

  it("Flow 3: parse_datasheet -> synthesize_board -> local_kicad_sync -> pcb_collab -> simulate_firmware -> incremental_eco -> fab_order", async () => {
    // 1. ecad_parse_datasheet
    const dsRes = await tools.get("ecad_parse_datasheet")!.handler({
      datasheetText: `MPN: STM32G030F6P6\nPackage: TSSOP-20\nSupply Voltage: 3.3V\nPin 1 | VDD | Power\nPin 2 | VSS | Ground\nPin 3 | NRST | Reset\nPin 4 | PA0 | GPIO`,
    });
    const dsPayload = parseToolJson<{ mpn: string; packageName: string; pins: unknown[] }>(
      dsRes,
      "ecad_parse_datasheet",
    );
    assert.strictEqual(dsPayload.mpn, "STM32G030F6P6");
    assert.ok(dsPayload.pins.length >= 4);

    // 2. ecad_synthesize_board
    const synthRes = await tools.get("ecad_synthesize_board")!.handler({
      prompt: "40x25mm USB-C board with 3.3V LDO, status LED, and 4-pin header",
      includeEnclosure: false,
      includeQuote: true,
      seed: 42,
    });
    const synthPayload = parseToolJson<{
      kicadSch: string;
      kicadPcb: string;
      bom: unknown[];
      fabQuote: { quotes: unknown[] };
    }>(synthRes, "ecad_synthesize_board");
    assert.ok(synthPayload.kicadSch.includes("(kicad_sch"));
    assert.ok(synthPayload.kicadPcb.includes("(kicad_pcb"));
    assert.ok(synthPayload.bom.length >= 3);
    assert.ok(synthPayload.fabQuote.quotes.length >= 2);

    // 3. ecad_local_kicad_sync (diff_card & plugin_script)
    const diffRes = await tools.get("ecad_local_kicad_sync")!.handler({
      action: "diff_card",
      beforeSexpr: synthPayload.kicadPcb,
      afterSexpr: synthPayload.kicadPcb,
    });
    const diffPayload = parseToolJson<{ summary: { addedFootprints: number } }>(diffRes, "ecad_local_kicad_sync");
    assert.strictEqual(diffPayload.summary.addedFootprints, 0);

    const pluginRes = await tools.get("ecad_local_kicad_sync")!.handler({
      action: "plugin_script",
      serverUrl: "http://127.0.0.1:8787",
    });
    const pluginPayload = parseToolJson<{ pythonScript: string }>(pluginRes, "ecad_local_kicad_sync");
    assert.ok(pluginPayload.pythonScript.includes("ActionPlugin"));

    // 4. ecad_pcb_collab
    const collabRes = await tools.get("ecad_pcb_collab")!.handler({
      kicadSexpr: synthPayload.kicadPcb,
      peerId: "peer-a",
      comment: {
        author: "omar",
        xMm: 10,
        yMm: 10,
        layer: "F.Cu",
        text: "Verify USB-C clearance",
      },
      snapshotLabel: "rev-1",
    });
    const collabPayload = parseToolJson<{
      kicadSexpr: string;
      comments: unknown[];
      snapshots: unknown[];
    }>(collabRes, "ecad_pcb_collab");
    assert.ok(collabPayload.kicadSexpr.includes("(kicad_pcb"));
    assert.strictEqual(collabPayload.comments.length, 1);
    assert.strictEqual(collabPayload.snapshots.length, 1);

    // 5. ecad_simulate_firmware (minimal MCU + LED board)
    const fwBoardRes = await tools.get("ecad_create_board")!.handler({ widthMm: 40, heightMm: 30 });
    const fwBoard = parseToolJson<{ kicadSexpr: string }>(fwBoardRes, "ecad_create_board");
    const fwPartsRes = await tools.get("ecad_add_parts")!.handler({
      kicadSexpr: fwBoard.kicadSexpr,
      parts: [
        { refDes: "U1", footprint: "SOIC-8", value: "MCU_ATtiny", xMm: 15, yMm: 15 },
        { refDes: "LED1", footprint: "LED_0603", value: "RED_LED", xMm: 28, yMm: 15 },
      ],
    });
    const fwParts = parseToolJson<{ kicadSexpr: string }>(fwPartsRes, "ecad_add_parts");
    const fwConnRes = await tools.get("ecad_connect_nets")!.handler({
      kicadSexpr: fwParts.kicadSexpr,
      connections: [
        { netName: "GPIO_LED", pins: ["U1.2", "LED1.1"] },
        { netName: "GND", pins: ["U1.4", "LED1.2"] },
      ],
    });
    const fwConn = parseToolJson<{ kicadSexpr: string }>(fwConnRes, "ecad_connect_nets");
    const fwSimRes = await tools.get("ecad_simulate_firmware")!.handler({
      kicadSexpr: fwConn.kicadSexpr,
      sketchSource: `
        const int LED_PIN = 2;
        void setup() { pinMode(LED_PIN, OUTPUT); }
        void loop() { digitalWrite(LED_PIN, HIGH); Serial.println("LED_ON"); delay(5); }
      `,
      durationMs: 20,
    });
    const fwSimPayload = parseToolJson<{
      leds: Array<{ refDes: string; on: boolean }>;
      serialOutput: string[];
      vcd: string;
    }>(fwSimRes, "ecad_simulate_firmware");
    assert.ok(fwSimPayload.leds.some((l) => l.refDes === "LED1" && l.on));
    assert.ok(fwSimPayload.serialOutput.some((s) => s.includes("LED_ON")));
    assert.ok(fwSimPayload.vcd.includes("$timescale 1us $end"));

    // 6. ecad_atopile_incremental_eco
    const baseAtoRes = await tools.get("ecad_atopile_to_pcb")!.handler({
      atoSource: CUSTOM_ATO_SOURCE,
      boardWidthMm: 45,
      boardHeightMm: 35,
      autoroute: true,
    });
    const baseAto = parseToolJson<{ kicadSexpr: string }>(baseAtoRes, "ecad_atopile_to_pcb");
    const updatedAto = `${CUSTOM_ATO_SOURCE}
    r_extra = new Resistor
    r_extra.resistance = 4.7kohm
    r_extra.footprint = "0603"
    vout ~> r_extra ~> gnd
`;
    const ecoRes = await tools.get("ecad_atopile_incremental_eco")!.handler({
      previousKicadSexpr: baseAto.kicadSexpr,
      atoSource: updatedAto,
      autoroute: true,
    });
    const ecoPayload = parseToolJson<{
      kicadSexpr: string;
      kicadSch: string;
      ecoSummary: { preservedComponents: string[]; addedComponents: string[] };
    }>(ecoRes, "ecad_atopile_incremental_eco");
    assert.ok(ecoPayload.kicadSexpr.includes("(kicad_pcb"));
    assert.ok(ecoPayload.kicadSch.includes("(kicad_sch"));
    assert.ok(ecoPayload.ecoSummary.preservedComponents.length >= 3);
    assert.ok(ecoPayload.ecoSummary.addedComponents.includes("r_extra"));

    // 7. ecad_fab_order
    const orderRes = await tools.get("ecad_fab_order")!.handler({
      kicadSexpr: synthPayload.kicadPcb,
      vendor: "jlcpcb",
      quantity: 5,
      assembleSmt: true,
      dryRun: true,
    });
    const orderPayload = parseToolJson<{
      payload: { vendor: string; gerberFiles: Record<string, string> };
      submission: { dryRun: boolean; status: string };
    }>(orderRes, "ecad_fab_order");
    assert.strictEqual(orderPayload.payload.vendor, "jlcpcb");
    assert.ok(Object.keys(orderPayload.payload.gerberFiles).length >= 1);
    assert.strictEqual(orderPayload.submission.dryRun, true);
  });
});

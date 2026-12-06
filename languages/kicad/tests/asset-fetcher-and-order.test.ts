// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  atopileSchematicToKiCadSch,
  buildFabOrderPayload,
  fetchLiveComponentAssets,
  submitFabOrder,
  type AtopileSchematicModelLike,
} from "../src/asset-fetcher-and-order.js";
import { addFootprintsToKiCadBoard, connectKiCadNets, createEmptyKiCadBoard } from "../src/board-builder.js";
import { parseKiCadFootprint, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

function jsonResponse(body: unknown, status = 200, statusText = "OK"): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

describe("@modelscript/kicad — Schematic Export, Live Asset Fetcher & Fab Order Submission", () => {
  it("converts AtopileSchematicModelLike to KiCad 8 .kicad_sch and round-trips through parseKiCadSchematic", () => {
    const model: AtopileSchematicModelLike = {
      title: "DividerPowerSheet",
      symbols: [
        {
          refDes: "R1",
          libId: "Device:R",
          value: "10k",
          footprint: "0603",
          xMm: 38.1,
          yMm: 38.1,
          pins: [
            { name: "p1", net: "vcc_3v3", xMm: 33.02, yMm: 38.1 },
            { name: "p2", net: "v_mid", xMm: 43.18, yMm: 38.1 },
          ],
        },
        {
          refDes: "R2",
          libId: "Device:R",
          value: "10k",
          footprint: "0603",
          xMm: 88.9,
          yMm: 38.1,
          pins: [
            { name: "p1", net: "v_mid", xMm: 83.82, yMm: 38.1 },
            { name: "p2", net: "gnd", xMm: 93.98, yMm: 38.1 },
          ],
        },
      ],
      wires: [
        {
          net: "vcc_3v3",
          points: [
            [33.02, 38.1],
            [30.48, 38.1],
          ],
        },
        {
          net: "v_mid",
          points: [
            [43.18, 38.1],
            [45.72, 38.1],
          ],
        },
        {
          net: "v_mid",
          points: [
            [83.82, 38.1],
            [81.28, 38.1],
          ],
        },
        {
          net: "v_mid",
          points: [
            [45.72, 38.1],
            [63.5, 38.1],
            [63.5, 45.72],
            [81.28, 45.72],
            [81.28, 38.1],
          ],
        },
        {
          net: "gnd",
          points: [
            [93.98, 38.1],
            [96.52, 38.1],
          ],
        },
      ],
      labels: [
        { net: "vcc_3v3", xMm: 30.48, yMm: 38.1, isPower: true },
        { net: "v_mid", xMm: 45.72, yMm: 38.1, isPower: false },
        { net: "gnd", xMm: 96.52, yMm: 38.1, isPower: true },
      ],
    };

    const schText = atopileSchematicToKiCadSch(model);
    assert.ok(schText.startsWith("(kicad_sch"));

    const parsed = parseKiCadSchematic(schText);
    assert.equal(parsed.diagnostics.length, 0);
    assert.equal(parsed.symbols.length, 2);

    const symR1 = parsed.symbols.find((s) => s.refDes === "R1");
    const symR2 = parsed.symbols.find((s) => s.refDes === "R2");
    assert.ok(symR1 && symR2);
    assert.equal(symR1.value, "10k");
    assert.equal(symR1.footprint, "0603");
    assert.ok(Math.abs((symR1.pins[0]?.sheetPos[0] ?? 0) - 33.02) < 1e-6);
    assert.ok(Math.abs((symR1.pins[0]?.sheetPos[1] ?? 0) - 38.1) < 1e-6);
    assert.ok(Math.abs((symR1.pins[1]?.sheetPos[0] ?? 0) - 43.18) < 1e-6);
    assert.ok(Math.abs((symR1.pins[1]?.sheetPos[1] ?? 0) - 38.1) < 1e-6);
    assert.ok(Math.abs((symR2.pins[0]?.sheetPos[0] ?? 0) - 83.82) < 1e-6);
    assert.ok(Math.abs((symR2.pins[0]?.sheetPos[1] ?? 0) - 38.1) < 1e-6);
    assert.ok(Math.abs((symR2.pins[1]?.sheetPos[0] ?? 0) - 93.98) < 1e-6);
    assert.ok(Math.abs((symR2.pins[1]?.sheetPos[1] ?? 0) - 38.1) < 1e-6);

    // 4 single-segment wires + 4 segments from the 5-point Manhattan wire = 8 wire segments
    assert.equal(parsed.wires.length, 8);
    assert.equal(parsed.labels.length, 3);
    assert.ok(parsed.labels.some((l) => l.kind === "global_label" && l.name === "vcc_3v3"));
    assert.ok(parsed.labels.some((l) => l.kind === "global_label" && l.name === "gnd"));
    assert.ok(parsed.labels.some((l) => l.kind === "label" && l.name === "v_mid"));
  });

  it("fetches EasyEDA/LCSC assets via fetcher and falls back cleanly when offline or on HTTP error", async () => {
    const requestedUrls: string[] = [];
    const mockEasyEdaResponse = {
      success: true,
      result: {
        title: "AMS1117-3.3",
        lcsc: { number: "C6186" },
        dataStr: {
          head: { c_para: { "Manufacturer Part": "AMS1117-3.3", package: "SOT-223" } },
          shape: [
            "P~show~0~1~0~0~0~^^~^^1~IN",
            "P~show~0~2~0~0~0~^^~^^2~GND",
            "P~show~0~3~0~0~0~^^~^^3~OUT",
            "P~show~0~4~0~0~0~^^~^^4~TAB",
          ],
        },
        packageDetail: {
          title: "SOT-223",
          dataStr: {
            head: { x: 0, y: 0, c_para: { package: "SOT-223" } },
            shape: [
              "PAD~RECT~-12.4~-9.05~5.9~3.74~1~~1~0",
              "PAD~RECT~-12.4~0~5.9~3.74~1~~2~0",
              "PAD~RECT~-12.4~9.05~5.9~3.74~1~~3~0",
              "PAD~RECT~12.4~0~5.9~13.0~1~~4~0",
              'SVGNODE~{"attrs":{"uuid":"abc123stepmodel"}}',
            ],
          },
        },
      },
    };

    const liveAsset = await fetchLiveComponentAssets(
      { lcscId: "C6186" },
      {
        fetcher: async (input) => {
          requestedUrls.push(String(input));
          return jsonResponse(mockEasyEdaResponse);
        },
      },
    );

    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0]!.includes("C6186"));
    assert.equal(liveAsset.source, "live_api");
    assert.equal(liveAsset.lcscId, "C6186");
    assert.equal(liveAsset.mpn, "AMS1117-3.3");
    assert.equal(liveAsset.footprintName, "SOT-223");
    assert.equal(liveAsset.symbolSummary.pinCount, 4);
    assert.equal(liveAsset.symbolSummary.pins[0]?.name, "IN");
    assert.equal(liveAsset.stepModelUrl, "https://modules.easyeda.com/3dmodel/abc123stepmodel");

    const parsedLiveFp = parseKiCadFootprint(liveAsset.kicadModSexpr);
    assert.equal(parsedLiveFp.diagnostics.length, 0);
    assert.equal(parsedLiveFp.footprint.pads.length, 4);

    // HTTP failure falls back cleanly to synthesized_fallback
    const errorFallback = await fetchLiveComponentAssets(
      { lcscId: "C25804", footprint: "0603" },
      {
        endpointUrl: "https://mock.easyeda.local/api",
        fetcher: async () => jsonResponse({ error: "upstream unavailable" }, 503, "Service Unavailable"),
      },
    );
    assert.equal(errorFallback.source, "synthesized_fallback");
    assert.equal(errorFallback.mpn, "RC0603FR-0710KL");
    assert.equal(errorFallback.footprintName, "0603");
    const parsedErrFp = parseKiCadFootprint(errorFallback.kicadModSexpr);
    assert.equal(parsedErrFp.diagnostics.length, 0);
    assert.equal(parsedErrFp.footprint.pads.length, 2);

    // Offline synthesis without fetcher or endpointUrl
    const offlineAsset = await fetchLiveComponentAssets({
      mpn: "CUSTOM_MCU",
      footprint: "QFN-32",
    });
    assert.equal(offlineAsset.source, "synthesized_fallback");
    assert.equal(offlineAsset.mpn, "CUSTOM_MCU");
    assert.equal(offlineAsset.footprintName, "QFN-32");
    assert.equal(offlineAsset.symbolSummary.pinCount, 32);
    const parsedOfflineFp = parseKiCadFootprint(offlineAsset.kicadModSexpr);
    assert.equal(parsedOfflineFp.diagnostics.length, 0);
    assert.equal(parsedOfflineFp.footprint.pads.length, 32);
  });

  it("builds fab order payloads and supports dryRun preview and mocked live submission", async () => {
    let pcb = createEmptyKiCadBoard({
      widthMm: 50,
      heightMm: 40,
      layers: 2,
      boardName: "SensorNode",
    });
    const added = addFootprintsToKiCadBoard(pcb, [
      { refDes: "R1", footprint: "0603", value: "10k", mpn: "RC0603FR-0710KL", xMm: 15, yMm: 20 },
      { refDes: "C1", footprint: "0603", value: "100nF", mpn: "CL10B104KB8NNNC", xMm: 25, yMm: 20 },
      { refDes: "U1", footprint: "SOT-223", value: "AMS1117-3.3", mpn: "AMS1117-3.3", xMm: 38, yMm: 20 },
    ]);
    pcb = added.kicadSexpr;
    const connected = connectKiCadNets(pcb, [
      { netName: "VCC", pins: ["U1.3", "R1.1", "C1.1"] },
      { netName: "GND", pins: ["U1.2", "C1.2"] },
      { netName: "SIG", pins: ["R1.2", "U1.1"] },
    ]);
    pcb = connected.kicadSexpr;

    const jlcpcbPayload = await buildFabOrderPayload(pcb, {
      vendor: "jlcpcb",
      quantity: 10,
      surfaceFinish: "ENIG",
      assembleSmt: true,
      shippingAddress: { name: "Ada Lovelace", country: "US", city: "Austin" },
    });

    assert.equal(jlcpcbPayload.vendor, "jlcpcb");
    assert.equal(jlcpcbPayload.quantity, 10);
    assert.equal(jlcpcbPayload.surfaceFinish, "ENIG");
    assert.equal(jlcpcbPayload.assembleSmt, true);
    assert.equal(jlcpcbPayload.boardSummary.widthMm, 50);
    assert.equal(jlcpcbPayload.boardSummary.heightMm, 40);
    assert.equal(jlcpcbPayload.boardSummary.layerCount, 2);
    assert.equal(jlcpcbPayload.boardSummary.componentCount, 3);
    assert.ok(jlcpcbPayload.gerberFiles["TopCopper.gbr"]);
    assert.ok(jlcpcbPayload.gerberFiles["BoardOutline.gbr"]);
    assert.ok(jlcpcbPayload.bomCsv.includes("Designator"));
    assert.ok(jlcpcbPayload.bomCsv.includes("R1"));
    assert.ok(jlcpcbPayload.cplCsv.startsWith('"Designator","Mid X","Mid Y","Layer","Rotation"'));
    assert.ok(jlcpcbPayload.cplCsv.includes('"U1"'));
    assert.ok(jlcpcbPayload.quote.totalCostUsd > 0);
    assert.ok(jlcpcbPayload.quote.pcbCostUsd > 0);

    // MacroFab payload uses standard centroid CSV and MacroFab quote
    const macrofabPayload = await buildFabOrderPayload(pcb, {
      vendor: "macrofab",
      quantity: 5,
      assembleSmt: true,
    });
    assert.equal(macrofabPayload.vendor, "macrofab");
    assert.equal(macrofabPayload.quote.vendor, "macrofab");
    assert.ok(macrofabPayload.cplCsv.startsWith("Designator,Val,Package,Mid X,Mid Y,Rotation,Layer,Height(mm)"));

    // Dry-run defaults to true and never performs HTTP requests
    let networkCalled = false;
    const preview = await submitFabOrder(jlcpcbPayload, {
      endpointUrl: "https://mock.fab.local/api/orders",
      fetcher: async () => {
        networkCalled = true;
        return jsonResponse({});
      },
    });
    assert.equal(networkCalled, false);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.status, "dry_run_preview");
    assert.ok(preview.orderId.startsWith("PREVIEW-JLCPCB-"));
    assert.equal(preview.totalCostUsd, jlcpcbPayload.quote.totalCostUsd);
    assert.equal(preview.fileCount, Object.keys(jlcpcbPayload.gerberFiles).length);

    // Live order submission (dryRun: false) POSTs payload with auth headers
    let capturedAuth = "";
    let capturedBody = "";
    const liveResult = await submitFabOrder(jlcpcbPayload, {
      dryRun: false,
      endpointUrl: "https://mock.fab.local/api/orders",
      apiKey: "fab-secret-token",
      fetcher: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        capturedAuth = headers["Authorization"] ?? "";
        capturedBody = String(init?.body ?? "");
        return jsonResponse({
          status: "confirmed",
          orderId: "JLC-2026-99881",
          checkoutUrl: "https://mock.fab.local/checkout/JLC-2026-99881",
          estimatedLeadTimeDays: 6,
        });
      },
    });

    assert.equal(capturedAuth, "Bearer fab-secret-token");
    assert.ok(capturedBody.includes('"vendor":"jlcpcb"'));
    assert.equal(liveResult.dryRun, false);
    assert.equal(liveResult.status, "confirmed");
    assert.equal(liveResult.orderId, "JLC-2026-99881");
    assert.equal(liveResult.checkoutUrl, "https://mock.fab.local/checkout/JLC-2026-99881");
    assert.equal(liveResult.estimatedLeadTimeDays, 6);
  });
});

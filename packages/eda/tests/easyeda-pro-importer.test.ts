// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStoredZipArchive } from "../../cad/src/utils/zip.js";
import {
  exportJlcpcbBomAndCpl,
  importEasyEdaProBoard,
  importEasyEdaProSchematic,
} from "../src/ecad/importers/easyeda-pro.js";
import { DEFAULT_DESIGN_RULES, generateManufacturingFiles, runDRC, type PCBLayout } from "../src/ecad/index.js";

function toDrcResult(layout: PCBLayout) {
  return runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: layout.pads.map((p, idx) => ({
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      ...(p.layers ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
      netId: p.net,
      component: p.component,
      pinName: `${p.component}.${idx + 1}`,
      selected: false,
    })),
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill / 2 + v.annularRing,
      drillRadius: v.drill / 2,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules: DEFAULT_DESIGN_RULES,
    expectedNets: new Map(),
  });
}

describe("EasyEDA Pro Importer & JLCPCB BOM/CPL Exporter", () => {
  const sampleJsonBoard = JSON.stringify({
    format: "easyeda-pro",
    unit: "mm",
    layers: [
      { id: "1", name: "TopLayer", type: "CONDUCTOR", thicknessMm: 0.035 },
      { id: "2", name: "BottomLayer", type: "CONDUCTOR", thicknessMm: 0.035 },
      { id: "3", name: "TopSilkLayer", type: "SILKSCREEN" },
      { id: "11", name: "BoardOutline", type: "OTHER" },
    ],
    outline: [
      [0, 0],
      [60, 0],
      [60, 40],
      [0, 40],
    ],
    components: [
      {
        designator: "R1",
        value: "10k",
        footprint: "R0603",
        lcsc: "C25804",
        x: 15,
        y: 20,
        rotation: 0,
        layer: "TopLayer",
        pads: [
          { pin: "1", x: -0.8, y: 0, width: 0.8, height: 0.9, shape: "rect", net: "VCC" },
          { pin: "2", x: 0.8, y: 0, width: 0.8, height: 0.9, shape: "rect", net: "SIG_A" },
        ],
      },
      {
        designator: "R2",
        value: "10k",
        footprint: "R0603",
        lcsc: "C25804",
        x: 25,
        y: 20,
        rotation: 90,
        layer: "TopLayer",
        pads: [
          { pin: "1", x: -0.8, y: 0, width: 0.8, height: 0.9, shape: "rect", net: "SIG_A" },
          { pin: "2", x: 0.8, y: 0, width: 0.8, height: 0.9, shape: "rect", net: "GND" },
        ],
      },
      {
        designator: "C1",
        value: "100nF",
        footprint: "C0603",
        lcsc: "C14663",
        x: 40,
        y: 20,
        rotation: 180,
        layer: "BottomLayer",
        pads: [
          { pin: "1", x: -0.8, y: 0, width: 0.8, height: 0.9, shape: "roundrect", net: "VCC" },
          { pin: "2", x: 0.8, y: 0, width: 0.8, height: 0.9, shape: "roundrect", net: "GND" },
        ],
      },
      {
        designator: "J1",
        value: "HDR-1x2",
        footprint: "HDR-1x2-2.54",
        x: 10,
        y: 10,
        rotation: 0,
        layer: "TopLayer",
        pads: [
          {
            pin: "1",
            x: 0,
            y: 0,
            width: 1.7,
            height: 1.7,
            drill: 1.0,
            shape: "circle",
            layer: "Multi-Layer",
            net: "VCC",
          },
          {
            pin: "2",
            x: 2.54,
            y: 0,
            width: 1.7,
            height: 1.7,
            drill: 1.0,
            shape: "circle",
            layer: "Multi-Layer",
            net: "GND",
          },
        ],
      },
    ],
    traces: [
      { start: [15.8, 20], end: [25, 19.2], width: 0.25, layer: "TopLayer", net: "SIG_A" },
      { start: [10, 10], end: [14.2, 20], width: 0.35, layer: "TopLayer", net: "VCC" },
    ],
    vias: [{ center: [32, 20], drill: 0.3, diameter: 0.6, net: "VCC" }],
    zones: [
      {
        net: "GND",
        layer: "BottomLayer",
        vertices: [
          [2, 2],
          [58, 2],
          [58, 38],
          [2, 38],
        ],
      },
    ],
  });

  it("imports structured EasyEDA Pro JSON board into valid PCBLayout, passes DRC, and exports Gerber", () => {
    const res = importEasyEdaProBoard(sampleJsonBoard);
    assert.strictEqual(res.warnings.length, 0);
    assert.deepStrictEqual(res.lcscParts, {
      R1: "C25804",
      R2: "C25804",
      C1: "C14663",
    });
    assert.strictEqual(res.stats.components, 4);
    assert.strictEqual(res.stats.pads, 8);
    assert.strictEqual(res.stats.traces, 2);
    assert.strictEqual(res.stats.vias, 1);
    assert.strictEqual(res.stats.nets, 3);
    assert.strictEqual(res.stats.lcscPartCount, 3);

    const { layout } = res;
    assert.ok(layout.outline);
    assert.strictEqual(layout.outline.vertices.length, 4);
    assert.ok(layout.stackup && layout.stackup.length >= 3);

    // Verify bottom layer mirroring & 90 deg rotation pad coordinates
    const r2Pads = layout.pads.filter((p) => p.component === "R2");
    assert.strictEqual(r2Pads.length, 2);
    assert.ok(Math.abs(r2Pads[0]!.center[0] - 25) < 1e-4);
    assert.ok(Math.abs(r2Pads[0]!.center[1] - 19.2) < 1e-4);

    const c1Pads = layout.pads.filter((p) => p.component === "C1");
    assert.strictEqual(c1Pads[0]!.layer, "BottomCopper");

    const j1Pads = layout.pads.filter((p) => p.component === "J1");
    assert.strictEqual(j1Pads[0]!.drill, 1.0);
    assert.deepStrictEqual(j1Pads[0]!.layers, ["TopCopper", "BottomCopper"]);

    const drc = toDrcResult(layout);
    const errorViolations = drc.violations.filter((v) => v.severity === "error");
    assert.strictEqual(errorViolations.length, 0, `Unexpected DRC errors: ${JSON.stringify(errorViolations)}`);

    const mfg = generateManufacturingFiles(layout);
    assert.ok(mfg.some((f) => f.filename === "TopCopper.gbr"));
    assert.ok(mfg.some((f) => f.filename === "BottomCopper.gbr"));
    assert.ok(mfg.some((f) => f.filename === "BoardOutline.gbr"));
  });

  it("imports .epro ZIP archive with project.json, .epcb NDJSON (mil units), and .esch schematic", () => {
    const epcbLines = [
      JSON.stringify(["HEAD", { unit: "mil" }]),
      JSON.stringify(["LAYER", "1", "TopLayer", "CONDUCTOR"]),
      JSON.stringify(["LAYER", "2", "BottomLayer", "CONDUCTOR"]),
      JSON.stringify(["LAYER", "11", "BoardOutline", "OTHER"]),
      JSON.stringify(["TRACK", "t_out1", 0, "", "11", 10, 0, 0, 1000, 0]),
      JSON.stringify(["TRACK", "t_out2", 0, "", "11", 10, 1000, 0, 1000, 1000]),
      JSON.stringify(["TRACK", "t_out3", 0, "", "11", 10, 1000, 1000, 0, 1000]),
      JSON.stringify(["TRACK", "t_out4", 0, "", "11", 10, 0, 1000, 0, 0]),
      JSON.stringify(["COMPONENT", "cmp1", 0, "1", 500, 500, 90, { device: "dev_esp32" }]),
      JSON.stringify(["ATTR", "a1", 0, "cmp1", "3", 500, 500, "Designator", "U1"]),
      JSON.stringify(["ATTR", "a2", 0, "cmp1", "3", 500, 500, "Value", "ESP32-S3-WROOM-1"]),
      JSON.stringify(["ATTR", "a3", 0, "cmp1", "3", 500, 500, "Footprint", "ESP32-S3-WROOM-1"]),
      JSON.stringify(["ATTR", "a4", 0, "cmp1", "3", 500, 500, "Supplier Part", "C2913202"]),
      JSON.stringify(["PAD", "p1", 0, "cmp1", "1", "1", "3V3", "RECT", 400, 500, 40, 20, 0, 0, 0]),
      JSON.stringify(["PAD", "p2", 0, "cmp1", "1", "2", "GND", "RECT", 600, 500, 40, 20, 0, 0, 0]),
      JSON.stringify(["TRACK", "tr1", 0, "3V3", "1", 10, 400, 500, 200, 500]),
      JSON.stringify(["VIA", "v1", 0, "GND", 650, 500, 12, 24]),
    ].join("\n");

    const eschLines = [
      JSON.stringify(["COMPONENT", "sym1", 0, 0, 0, 0, { Designator: "U1", Value: "ESP32-S3-WROOM-1" }]),
      JSON.stringify(["ATTR", "sa1", 0, "sym1", 0, 0, 0, "Footprint", "ESP32-S3-WROOM-1"]),
      JSON.stringify(["ATTR", "sa2", 0, "sym1", 0, 0, 0, "LCSC Part", "C2913202"]),
      JSON.stringify(["PIN", "sp1", "sym1", "3V3", "3V3"]),
      JSON.stringify(["PIN", "sp2", "sym1", "GND", "GND"]),
    ].join("\n");

    const projectJson = JSON.stringify({
      name: "SensorNode",
      devices: {
        dev_esp32: { attributes: { "LCSC Part": "C2913202", Footprint: "ESP32-S3-WROOM-1" } },
      },
    });

    const eproBytes = createStoredZipArchive({
      "project.json": projectJson,
      "PCB/main.epcb": epcbLines,
      "SHEET/main.esch": eschLines,
    });

    const boardRes = importEasyEdaProBoard(eproBytes);
    assert.strictEqual(boardRes.warnings.length, 0, JSON.stringify(boardRes.warnings));
    assert.strictEqual(boardRes.lcscParts["U1"], "C2913202");
    assert.ok(boardRes.layout.outline);
    assert.strictEqual(boardRes.layout.outline.vertices.length, 4);
    // 1000 mil = 25.4 mm
    const maxX = Math.max(...boardRes.layout.outline.vertices.map((v) => v[0]));
    assert.ok(Math.abs(maxX - 25.4) < 1e-4);
    assert.strictEqual(boardRes.layout.vias.length, 1);
    assert.ok(Math.abs(boardRes.layout.vias[0]!.drill - 0.3048) < 1e-4);

    const schRes = importEasyEdaProSchematic(eproBytes);
    assert.strictEqual(schRes.components.length, 1);
    assert.strictEqual(schRes.components[0]!.refdes, "U1");
    assert.strictEqual(schRes.components[0]!.lcscPart, "C2913202");
    assert.strictEqual(schRes.nets.length, 2);
  });

  it("imports structured EasyEDA Pro schematic JSON", () => {
    const schJson = JSON.stringify({
      schematic: {
        components: [
          {
            refdes: "U1",
            value: "STM32G030F6P6",
            footprint: "TSSOP-20",
            lcscPart: "C529315",
            pins: ["VDD", "VSS", "PA0"],
          },
          {
            refdes: "R1",
            value: "10k",
            footprint: "R0603",
            lcsc: "C25804",
            pins: ["1", "2"],
          },
        ],
        nets: [
          { name: "3V3", pins: ["U1.VDD", "R1.1"] },
          { name: "GND", pins: ["U1.VSS"] },
        ],
      },
    });

    const res = importEasyEdaProSchematic(schJson);
    assert.strictEqual(res.warnings.length, 0);
    assert.strictEqual(res.components.length, 2);
    assert.strictEqual(res.lcscParts["U1"], "C529315");
    assert.strictEqual(res.lcscParts["R1"], "C25804");
    assert.strictEqual(res.nets.length, 2);
  });

  it("exports JLCPCB-ready BOM and CPL CSVs with grouped BOM rows and LCSC overrides", () => {
    const imported = importEasyEdaProBoard(sampleJsonBoard);
    const out = exportJlcpcbBomAndCpl(imported.layout, {
      ...imported.lcscParts,
      J1: "C124375",
    });

    const bomLines = out.bomCsv.split("\n");
    assert.strictEqual(bomLines[0], "Comment,Designator,Footprint,LCSC Part #");
    // R1 and R2 share (10k, R0603, C25804), so 3 grouped BOM rows + 1 header = 4 lines
    assert.strictEqual(bomLines.length, 4);
    assert.ok(out.bomRows.some((r) => r.designator === "R1,R2" && r.quantity === 2 && r.lcscPart === "C25804"));
    assert.ok(out.bomRows.some((r) => r.designator === "J1" && r.lcscPart === "C124375"));
    assert.strictEqual(out.missingLcscDesignators.length, 0);

    const cplLines = out.cplCsv.split("\n");
    assert.strictEqual(cplLines[0], "Designator,Val,Package,Mid X,Mid Y,Rotation,Layer");
    assert.strictEqual(cplLines.length, 5);
    const c1Row = out.cplRows.find((r) => r.designator === "C1");
    assert.ok(c1Row);
    assert.strictEqual(c1Row.layer, "Bottom");
    assert.strictEqual(c1Row.rotation, 180);
  });
});

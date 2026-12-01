// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { plotKiCadBoardSvg, plotKiCadSchematicSvg } from "../src/plot-svg.js";
import {
  compareBomOutputs,
  compareDrcSummaries,
  compareErcSummaries,
  comparePosOutputs,
  detectKiCadCli,
  runKiCadCliOracle,
} from "./kicad-cli-oracle.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BLINKER_DIR = path.resolve(__dirname, "../examples/03-555-blinker-pcb");

describe("@modelscript/kicad — SVG Plotter & kicad-cli Oracle", () => {
  it("plots blinker.kicad_pcb into a well-formed self-contained SVG with expected layers and elements", () => {
    const pcbSrc = fs.readFileSync(path.join(BLINKER_DIR, "blinker.kicad_pcb"), "utf8");
    const board = parseKiCadBoard(pcbSrc);
    assert.strictEqual(board.diagnostics.length, 0);

    const svg = plotKiCadBoardSvg(board);
    assert(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), "SVG must declare xmlns");
    assert(svg.endsWith("</svg>"), "SVG must close cleanly");
    assert(svg.includes('viewBox="'), "SVG must include viewBox");
    assert(svg.includes('width="'), "SVG must include width");
    assert(svg.includes('height="'), "SVG must include height");

    for (const layerId of ["layer-zones", "layer-B_Cu", "layer-F_Cu", "layer-vias", "layer-Edge_Cuts", "layer-SilkS"]) {
      assert(svg.includes(`<g id="${layerId}"`), `Expected <g id="${layerId}"> group in board SVG`);
    }

    for (const refDes of ["U1", "R1", "R2", "C1"]) {
      assert(svg.includes(`>${refDes}</text>`), `Expected refDes '${refDes}' in silkscreen layer`);
    }

    assert(svg.includes("<line "), "Expected trace <line> elements");
    assert(svg.includes("<rect "), "Expected pad/background <rect> elements");
    assert(svg.includes("<polygon "), "Expected Edge.Cuts / zone <polygon> elements");
  });

  it("supports board plot options: light theme, courtyards, hidden silkscreen, arcs, vias, and XML escaping", () => {
    const richPcb = `(kicad_pcb
      (version 20240108)
      (layers
        (0 "F.Cu" signal)
        (1 "In1.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG")
      (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
      (footprint "Custom:Test&Part"
        (layer "F.Cu")
        (at 20 15 45)
        (property "Reference" "U<1>")
        (property "Value" "AMP")
        (fp_rect (start -2 -2) (end 2 2) (stroke (width 0.05) (type default)) (fill none) (layer "F.CrtYd"))
        (pad "1" thru_hole circle (at -1 0) (size 1.4 1.4) (drill 0.8) (layers "*.Cu" "*.Mask") (net 1 "SIG"))
      )
      (segment (start 5 5) (end 15 5) (width 0.25) (layer "In1.Cu") (net 1))
      (arc (start 15 5) (mid 18 7) (end 19 10) (width 0.25) (layer "F.Cu") (net 1))
      (via (at 15 5) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))
    )`;
    const board = parseKiCadBoard(richPcb);

    const svg = plotKiCadBoardSvg(board, {
      theme: "light",
      widthPx: 640,
      heightPx: 480,
      showSilkscreen: true,
      showCourtyards: true,
    });
    assert(svg.includes('width="640" height="480"'));
    assert(svg.includes('id="layer-In1_Cu"'));
    assert(svg.includes('id="layer-CrtYd"'));
    assert(svg.includes('<path d="M '), "Expected circular arc <path>");
    assert(svg.includes("<circle "), "Expected via/pad <circle>");
    assert(svg.includes("&lt;1&gt;"), "Expected XML-escaped refDes text");
    assert(!svg.includes(">U<1><"), "Raw unescaped '<' must not appear inside <text>");

    const noSilkSvg = plotKiCadBoardSvg(board, { showSilkscreen: false });
    assert(!noSilkSvg.includes('id="layer-SilkS"'), "showSilkscreen: false should omit layer-SilkS");

    const emptyBoard = parseKiCadBoard(`(kicad_pcb (version 20240108) (net 0 ""))`);
    const emptySvg = plotKiCadBoardSvg(emptyBoard);
    assert(emptySvg.startsWith("<svg ") && emptySvg.endsWith("</svg>"));
  });

  it("plots blinker.kicad_sch into a well-formed SVG with symbols, wires, and labels", () => {
    const schSrc = fs.readFileSync(path.join(BLINKER_DIR, "blinker.kicad_sch"), "utf8");
    const sch = parseKiCadSchematic(schSrc);
    assert.strictEqual(sch.diagnostics.length, 0);

    const svg = plotKiCadSchematicSvg(sch);
    assert(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), "Schematic SVG must declare xmlns");
    assert(svg.endsWith("</svg>"), "Schematic SVG must close cleanly");
    assert(svg.includes('viewBox="'), "Schematic SVG must include viewBox");
    assert(svg.includes('id="layer-wires"'));
    assert(svg.includes('id="layer-symbols"'));
    assert(svg.includes('id="layer-labels"'));
    assert(svg.includes("<line "), "Expected schematic wire <line> elements");

    for (const text of ["U1", "NE555", "R1", "10k", "R2", "47k", "C1", "10uF", "VCC", "GND", "OUT"]) {
      assert(svg.includes(`>${text}</text>`), `Expected '${text}' label in schematic SVG`);
    }
  });

  it("plots buses, junctions, no-connects, pins, and hierarchical sheets in plotKiCadSchematicSvg", () => {
    const schSrc = `(kicad_sch
      (version 20231120)
      (generator "eeschema")
      (lib_symbols
        (symbol "Device:R"
          (symbol "R_0_1"
            (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
            (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
          )
        )
      )
      (wire (pts (xy 50 40) (xy 50 46.19)))
      (bus (pts (xy 80 40) (xy 110 40)))
      (bus_entry (at 80 40) (size 2.54 2.54))
      (junction (at 50 40))
      (no_connect (at 50 53.81))
      (label "NET_1" (at 50 40 0))
      (hierarchical_label "H_BUS" (at 82.54 42.54 0))
      (symbol (lib_id "Device:R") (at 50 50 0)
        (property "Reference" "R1")
        (property "Value" "4.7k")
      )
    )`;
    const sch = parseKiCadSchematic(schSrc);
    const schWithSheets = {
      ...sch,
      sheets: [
        {
          sheetName: "PowerStage",
          sheetFile: "power.kicad_sch",
          at: [120, 30] as [number, number],
          size: [30, 20] as [number, number],
          pins: [{ name: "VIN", direction: "input", at: [120, 38] as [number, number] }],
        },
      ],
    };

    const svg = plotKiCadSchematicSvg(schWithSheets, { theme: "light" });
    assert(svg.includes('id="layer-sheets"'));
    assert(svg.includes('id="layer-buses"'));
    assert(svg.includes('id="layer-junctions"'));
    assert(svg.includes('id="layer-no_connects"'));
    assert(svg.includes(">PowerStage</text>"));
    assert(svg.includes(">VIN</text>"));
    assert(svg.includes('<path d="M '), "Expected X marker <path> for no_connect");
  });

  it("compares ModelScript BOM rows against captured kicad-cli BOM CSV payloads", () => {
    const msRows = [
      { refs: ["C1"], value: "10uF", footprint: "Capacitor_SMD:C_0603", quantity: 1 },
      { refs: ["R1", "R2"], value: "10k", footprint: "Resistor_SMD:R_0603", quantity: 2 },
      { refs: ["U1"], value: "NE555", footprint: "Package_SO:SOIC-8", quantity: 1 },
    ];

    const matchingCsv = [
      '"Refs","Value","Footprint","Qty","DNP"',
      '"C1","10uF","Capacitor_SMD:C_0603","1",""',
      '"R1, R2","10k","Resistor_SMD:R_0603","2",""',
      '"U1","NE555","Package_SO:SOIC-8","1",""',
    ].join("\n");

    const ok = compareBomOutputs(msRows, matchingCsv);
    assert.strictEqual(ok.matched, true);
    assert.deepStrictEqual(ok.missingRefs, []);
    assert.deepStrictEqual(ok.extraRefs, []);
    assert.deepStrictEqual(ok.mismatches, []);

    const mismatchCsv = [
      '"Refs","Value","Footprint","Qty"',
      '"C1","22uF","Capacitor_SMD:C_0603","1"',
      '"R1","10k","Resistor_SMD:R_0603","1"',
      '"D1","1N4148","Diode_SMD:D_SOD-123","1"',
    ].join("\n");

    const diff = compareBomOutputs(msRows, mismatchCsv);
    assert.strictEqual(diff.matched, false);
    assert.deepStrictEqual(diff.missingRefs, ["D1"]);
    assert.deepStrictEqual(diff.extraRefs, ["R2", "U1"]);
    assert(diff.mismatches.some((m) => m.includes("C1") && m.includes("10uF") && m.includes("22uF")));
  });

  it("compares ModelScript POS rows against captured kicad-cli POS CSV payloads", () => {
    const msPos = [
      { ref: "C1", posXMm: 14, posYMm: 20, rotDeg: 0, side: "top" as const },
      { ref: "R1", posXMm: 38, posYMm: 16, rotDeg: 90, side: "top" as const },
      { ref: "U1", posXMm: 25, posYMm: 20, rotDeg: 180, side: "bottom" as const },
    ];

    const matchingPosCsv = [
      "Ref,Val,Package,PosX,PosY,Rot,Side",
      '"C1","10uF","Capacitor_SMD:C_0603",14.0000,20.0000,0.0000,"top"',
      '"R1","10k","Resistor_SMD:R_0603",38.0100,15.9900,90.0000,"top"',
      '"U1","NE555","Package_SO:SOIC-8",25.0000,20.0000,-180.0000,"bottom"',
    ].join("\n");

    const ok = comparePosOutputs(msPos, matchingPosCsv, 0.05);
    assert.strictEqual(ok.matched, true);
    assert.deepStrictEqual(ok.missingRefs, []);
    assert.deepStrictEqual(ok.extraRefs, []);
    assert.deepStrictEqual(ok.positionDiffs, []);

    const driftedPosCsv = [
      "Ref,Val,Package,PosX,PosY,Rot,Side",
      '"C1","10uF","Capacitor_SMD:C_0603",14.5000,20.0000,0.0000,"top"',
      '"R1","10k","Resistor_SMD:R_0603",38.0000,16.0000,45.0000,"bottom"',
    ].join("\n");

    const diff = comparePosOutputs(msPos, driftedPosCsv, 0.05);
    assert.strictEqual(diff.matched, false);
    assert.deepStrictEqual(diff.extraRefs, ["U1"]);
    assert(diff.positionDiffs.some((d) => d.includes("C1")));
    assert(diff.positionDiffs.some((d) => d.includes("R1") && d.includes("rotation")));
    assert(diff.positionDiffs.some((d) => d.includes("R1") && d.includes("side")));
  });

  it("summarizes DRC and ERC comparisons and detects kicad-cli gracefully", async () => {
    const drcSummary = compareDrcSummaries(
      [
        { rule: "clearance", message: "Clearance violation" },
        { rule: "track_width", message: "Track width too narrow" },
        { rule: "clearance", message: "Another clearance violation" },
      ],
      {
        violations: [
          { type: "clearance", description: "Clearance between pad and track" },
          { type: "track_width", description: "Track too thin" },
        ],
      },
    );
    assert.strictEqual(drcSummary.modelscriptCount, 3);
    assert.strictEqual(drcSummary.kicadCount, 2);
    assert.deepStrictEqual(drcSummary.kicadTypes, ["clearance", "track_width"]);
    assert.deepStrictEqual(drcSummary.modelscriptRules, ["clearance", "track_width"]);

    const ercSummary = compareErcSummaries(
      [
        { code: "K3002", message: "Unconnected pin" },
        { code: "K3003", message: "Power pin not driven" },
      ],
      {
        sheets: [
          {
            violations: [
              { type: "pin_not_connected", description: "Pin not connected" },
              { type: "power_pin_not_driven", description: "Input power pin not driven" },
            ],
          },
        ],
      },
    );
    assert.strictEqual(ercSummary.modelscriptCount, 2);
    assert.strictEqual(ercSummary.kicadCount, 2);
    assert.deepStrictEqual(ercSummary.kicadTypes, ["pin_not_connected", "power_pin_not_driven"]);
    assert.deepStrictEqual(ercSummary.modelscriptCodes, ["K3002", "K3003"]);

    const detection = detectKiCadCli();
    assert.strictEqual(typeof detection.available, "boolean");

    if (!detection.available) {
      const skipped = await runKiCadCliOracle(path.join(BLINKER_DIR, "blinker.kicad_pcb"));
      assert.strictEqual(skipped.skipped, true);
      assert(typeof skipped.reason === "string" && skipped.reason.length > 0);
    }
  });
});

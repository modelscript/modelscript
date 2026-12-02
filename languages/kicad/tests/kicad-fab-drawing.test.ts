// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { generateKiCadFabDrawing } from "../src/fab-drawing.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

function assertWellFormedXmlFragment(svg: string): void {
  assert(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), "SVG must start with xmlns root");
  assert(svg.endsWith("</svg>"), "SVG must end with </svg>");
  assert(svg.includes('viewBox="0 0 1200 820"'), "SVG must have 1200x820 viewBox");
  assert(svg.includes('width="1200"'), "SVG must have width=1200");
  assert(svg.includes('height="820"'), "SVG must have height=820");

  // Basic XML tag balance & unescaped '&' check
  const invalidAmp = /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(svg);
  assert.strictEqual(invalidAmp, false, "SVG must not contain unescaped '&' characters");

  const stack: string[] = [];
  const tagRe = /<\/?([A-Za-z_][A-Za-z0-9_:-]*)(?:\s+[^<>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(svg)) !== null) {
    const full = match[0];
    const tag = match[1]!;
    const selfClosing = match[2] === "/";
    if (full.startsWith("</")) {
      const top = stack.pop();
      assert.strictEqual(top, tag, `Expected closing </${top}> but found </${tag}>`);
    } else if (!selfClosing) {
      stack.push(tag);
    }
  }
  assert.strictEqual(stack.length, 0, `Unclosed XML tags remain: ${stack.join(", ")}`);
}

const MULTI_LAYER_BOARD_SRC = `(kicad_pcb
  (version 20240108)
  (generator "modelscript-test")
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" signal)
    (2 "In2.Cu" signal)
    (31 "B.Cu" signal)
    (37 "F.SilkS" user "F.Silkscreen")
    (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.SilkS" (type "Top Silk Screen"))
      (layer "F.Mask" (type "Top Solder Mask") (thickness 0.01))
      (layer "F.Cu" (type "copper") (thickness 0.035) (material "Copper"))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.5))
      (layer "In1.Cu" (type "copper") (thickness 0.035) (material "Copper"))
      (layer "dielectric 2" (type "core") (thickness 1.06) (material "FR4") (epsilon_r 4.6))
      (layer "In2.Cu" (type "copper") (thickness 0.035) (material "Copper"))
      (layer "dielectric 3" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.5))
      (layer "B.Cu" (type "copper") (thickness 0.035) (material "Copper"))
      (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.01))
    )
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (net 3 "SIG_A")

  (gr_rect (start 10 20) (end 90 80) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))

  (footprint "Package_QFP:LQFP-32_7x7mm"
    (layer "F.Cu")
    (at 45 50 45)
    (property "Reference" "U1")
    (property "Value" "STM32F103")
    (fp_rect (start -3.5 -3.5) (end 3.5 3.5) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
    (fp_rect (start -4.2 -4.2) (end 4.2 4.2) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))
    (pad "1" smd rect (at -3.0 -3.0) (size 1.2 0.5) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd rect (at -3.0 -2.0) (size 1.2 0.5) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )

  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 30 35 90)
    (property "Reference" "R1")
    (property "Value" "10k")
    (fp_rect (start -0.8 -0.4) (end 0.8 0.4) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
    (pad "1" smd roundrect (at -0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Mask") (net 3 "SIG_A"))
  )

  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "B.Cu")
    (at 35 35 0)
    (property "Reference" "R2")
    (property "Value" "10k")
    (fp_rect (start -0.8 -0.4) (end 0.8 0.4) (stroke (width 0.1) (type solid)) (fill none) (layer "B.Fab"))
    (pad "1" smd roundrect (at -0.75 0) (size 0.8 0.9) (layers "B.Cu" "B.Mask") (net 3 "SIG_A"))
    (pad "2" smd roundrect (at 0.75 0) (size 0.8 0.9) (layers "B.Cu" "B.Mask") (net 2 "GND"))
  )

  (footprint "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical"
    (layer "F.Cu")
    (at 72 40 0)
    (property "Reference" "J1")
    (property "Value" "HDR_1X4")
    (fp_rect (start -1.27 -1.27) (end 1.27 8.89) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab"))
    (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 1 "VCC"))
    (pad "2" thru_hole circle (at 0 2.54) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 2 "GND"))
    (pad "3" thru_hole circle (at 0 5.08) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 3 "SIG_A"))
    (pad "4" thru_hole circle (at 0 7.62) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 2 "GND"))
    (pad "" np_thru_hole circle (at 1.5 3.81) (size 0.8 0.8) (drill 0.8) (layers "*.Cu" "*.Mask"))
  )

  (footprint "MountingHole:MountingHole_3.2mm_M3"
    (layer "F.Cu")
    (at 15 25 0)
    (property "Reference" "H1")
    (property "Value" "M3")
    (pad "1" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask"))
  )

  (footprint "MountingHole:MountingHole_3.2mm_M3"
    (layer "F.Cu")
    (at 85 75 0)
    (property "Reference" "H2")
    (property "Value" "M3")
    (pad "1" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask"))
  )

  (segment (start 42 47) (end 30 35) (width 0.25) (layer "F.Cu") (net 1))
  (via (at 55 45) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (via (at 58 45) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (via (at 62 45) (size 0.8) (drill 0.45) (layers "F.Cu" "B.Cu") (net 3))
)`;

describe("@modelscript/kicad — Automated Fabrication & Assembly Drawing Generator", () => {
  it("generates accurate drill table, stackup, dimensions, and valid 1200x820 SVGs for a multi-layer board", () => {
    const res = generateKiCadFabDrawing(MULTI_LAYER_BOARD_SRC, {
      title: "Telemetry Controller Rev B",
      revision: "B",
      date: "2026-12-01",
      ipcClass: "Class 3",
      surfaceFinish: "ENIG",
      solderMaskColor: "Matte Black LPI",
      silkscreenColor: "White Legend",
      minTrackSpaceMm: 0.125,
    });

    assert.strictEqual(res.boardWidthMm, 80);
    assert.strictEqual(res.boardHeightMm, 60);
    assert.strictEqual(res.layerCount, 4);
    assert.strictEqual(res.totalThicknessMm, 1.62); // 2*0.01 mask + 4*0.035 cu + 0.2 + 1.06 + 0.2
    assert.strictEqual(res.componentCount, 6);
    assert.strictEqual(res.totalHoles, 10); // 3 vias + 4 PTH pads + 1 NPTH pad + 2 mounting holes

    // Verify drillTable sorted ascending with distinct symbols
    assert.strictEqual(res.drillTable.length, 5);
    assert.deepStrictEqual(
      res.drillTable.map((d) => ({
        diameterMm: d.diameterMm,
        plated: d.plated,
        holeKind: d.holeKind,
        count: d.count,
        toleranceMm: d.toleranceMm,
      })),
      [
        { diameterMm: 0.3, plated: true, holeKind: "via", count: 2, toleranceMm: "+/-0.075" },
        { diameterMm: 0.45, plated: true, holeKind: "via", count: 1, toleranceMm: "+/-0.075" },
        { diameterMm: 0.8, plated: false, holeKind: "pad_npth", count: 1, toleranceMm: "+/-0.050" },
        { diameterMm: 1.0, plated: true, holeKind: "pad_pth", count: 4, toleranceMm: "+/-0.075" },
        { diameterMm: 3.2, plated: false, holeKind: "mounting", count: 2, toleranceMm: "+/-0.050" },
      ],
    );

    const symbols = res.drillTable.map((d) => d.symbol);
    assert.strictEqual(new Set(symbols).size, symbols.length, "All drill symbols must be unique");

    // Verify XML / SVG structure on both sheets
    assertWellFormedXmlFragment(res.fabDrawingSvg);
    assertWellFormedXmlFragment(res.assemblyDrawingSvg);

    // Verify fabDrawingSvg content
    assert(res.fabDrawingSvg.includes("80.00 mm"), "Fab SVG must show exact board width");
    assert(res.fabDrawingSvg.includes("60.00 mm"), "Fab SVG must show exact board height");
    assert(res.fabDrawingSvg.includes("IPC-6012 CLASS 3"), "Fab SVG must include IPC-6012 Class 3 note");
    assert(res.fabDrawingSvg.includes("ENIG"), "Fab SVG must include surface finish");
    assert(res.fabDrawingSvg.includes("Matte Black LPI"), "Fab SVG must include solder mask color");
    assert(res.fabDrawingSvg.includes("0.125 mm"), "Fab SVG must include min trace/space");
    assert(res.fabDrawingSvg.includes("1.620 mm"), "Fab SVG must include stackup total thickness");
    assert(res.fabDrawingSvg.includes("In1.Cu"), "Fab SVG must include inner layer stackup info");
    assert(
      res.fabDrawingSvg.includes("Sheet 1 of 2 — Fabrication Drawing"),
      "Fab SVG must include Sheet 1 title block",
    );
    for (const entry of res.drillTable) {
      assert(res.fabDrawingSvg.includes(entry.symbol), `Fab SVG must include drill symbol '${entry.symbol}'`);
      assert(
        res.fabDrawingSvg.includes(`data-drill-symbol="${entry.symbol}"`),
        `Fab SVG must render drill glyph for '${entry.symbol}'`,
      );
    }

    // Verify assemblyDrawingSvg content
    assert(
      res.assemblyDrawingSvg.includes("Sheet 2 of 2 — Assembly Drawing"),
      "Assembly SVG must include Sheet 2 title block",
    );
    assert(res.assemblyDrawingSvg.includes("SMD: 3"), "Assembly SVG must show SMD count");
    assert(res.assemblyDrawingSvg.includes("THT: 1"), "Assembly SVG must show THT count");
    assert(res.assemblyDrawingSvg.includes("MECH: 2"), "Assembly SVG must show MECH count");
    for (const refDes of ["U1", "R1", "R2", "J1", "H1", "H2"]) {
      assert(res.assemblyDrawingSvg.includes(`>${refDes}</text>`), `Assembly SVG must include RefDes '${refDes}'`);
    }
    assert(res.assemblyDrawingSvg.includes('data-pin1="U1"'), "Assembly SVG must render Pin-1 indicator for U1");
    assert(res.assemblyDrawingSvg.includes('data-pin1="J1"'), "Assembly SVG must render Pin-1 indicator for J1");
    assert(res.assemblyDrawingSvg.includes("STM32F103"), "Assembly SVG BOM must include Value");
    assert(res.assemblyDrawingSvg.includes("LQFP-32_7x7mm"), "Assembly SVG BOM must include Footprint");
    assert(res.assemblyDrawingSvg.includes("R1, R2"), "Assembly SVG BOM must group identical 10k 0603 resistors");
    assert(res.assemblyDrawingSvg.includes("rotate(-45"), "Assembly SVG must rotate U1 footprint body by 45 degrees");
  });

  it("falls back cleanly to standard 1.6 mm 2-layer and 4-layer FR4 stackups when board.stackup is empty", () => {
    const twoLayerNoStackup = `(kicad_pcb
      (version 20240108)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
      (gr_line (start 0 0) (end 50 0) (layer "Edge.Cuts"))
      (gr_line (start 50 0) (end 50 30) (layer "Edge.Cuts"))
      (gr_line (start 50 30) (end 0 30) (layer "Edge.Cuts"))
      (gr_line (start 0 30) (end 0 0) (layer "Edge.Cuts"))
    )`;

    const res2 = generateKiCadFabDrawing(twoLayerNoStackup, { date: "2026-12-01", units: "mil" });
    assert.strictEqual(res2.layerCount, 2);
    assert.strictEqual(res2.totalThicknessMm, 1.6);
    assert.strictEqual(res2.boardWidthMm, 50);
    assert.strictEqual(res2.boardHeightMm, 30);
    assert(res2.fabDrawingSvg.includes("1.600 mm"), "Fallback 2L thickness 1.600 mm must appear");
    assert(res2.fabDrawingSvg.includes("mil"), "Mil units must appear when units='mil'");
    assertWellFormedXmlFragment(res2.fabDrawingSvg);
    assertWellFormedXmlFragment(res2.assemblyDrawingSvg);

    const fourLayerNoStackup = `(kicad_pcb
      (version 20240108)
      (layers
        (0 "F.Cu" signal)
        (1 "In1.Cu" signal)
        (2 "In2.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (gr_poly (pts (xy 0 0) (xy 40 0) (xy 40 25) (xy 0 25)) (layer "Edge.Cuts"))
    )`;

    const res4 = generateKiCadFabDrawing(parseKiCadBoard(fourLayerNoStackup), { date: "2026-12-01" });
    assert.strictEqual(res4.layerCount, 4);
    assert.strictEqual(res4.totalThicknessMm, 1.6);
    assert.strictEqual(res4.boardWidthMm, 40);
    assert.strictEqual(res4.boardHeightMm, 25);
    assert(res4.fabDrawingSvg.includes("In1.Cu"));
    assert(res4.fabDrawingSvg.includes("In2.Cu"));
  });

  it("XML-escapes special characters in titles, options, RefDes, values, and footprints", () => {
    const specialBoard = `(kicad_pcb
      (version 20240108)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
      (gr_circle (center 25 25) (end 50 25) (layer "Edge.Cuts"))
      (footprint "Custom&Lib:BGA<4x4>_'Test'"
        (layer "F.Cu")
        (at 25 25 0)
        (property "Reference" "U<1>&A")
        (property "Value" "R&D <100> \\"Special\\" 'Part'")
        (pad "A1" smd circle (at -1 -1) (size 0.5 0.5) (layers "F.Cu" "F.Mask"))
      )
    )`;

    const res = generateKiCadFabDrawing(specialBoard, {
      title: "Board <A> & \"B\" 'C'",
      surfaceFinish: "HASL & ENIG <Lead-Free>",
      solderMaskColor: "Blue & Matte",
      silkscreenColor: 'White "Ink"',
      date: "2026-12-01",
    });

    assertWellFormedXmlFragment(res.fabDrawingSvg);
    assertWellFormedXmlFragment(res.assemblyDrawingSvg);

    assert(res.fabDrawingSvg.includes("Board &lt;A&gt; &amp; &quot;B&quot; &apos;C&apos;"));
    assert(res.fabDrawingSvg.includes("HASL &amp; ENIG &lt;Lead-Free&gt;"));
    assert(res.assemblyDrawingSvg.includes("U&lt;1&gt;&amp;A"));
    assert(res.assemblyDrawingSvg.includes("R&amp;D &lt;100&gt; &quot;Special&quot; &apos;Part&apos;"));
    assert(res.assemblyDrawingSvg.includes('data-pin1="U&lt;1&gt;&amp;A"'));
    // Board diameter 50mm circle
    assert(Math.abs(res.boardWidthMm - 50) < 0.05);
    assert(Math.abs(res.boardHeightMm - 50) < 0.05);
  });

  it("falls back to footprints/pads/segments bounding box when Edge.Cuts outline is absent", () => {
    const noOutlineBoard = `(kicad_pcb
      (version 20240108)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
      (footprint "Resistor_SMD:R_0805"
        (layer "F.Cu")
        (at 10 10 0)
        (property "Reference" "R1")
        (property "Value" "1k")
        (pad "1" smd rect (at -1 0) (size 1 1.2) (layers "F.Cu"))
        (pad "2" smd rect (at 1 0) (size 1 1.2) (layers "F.Cu"))
      )
      (segment (start 11 10) (end 30 22) (width 0.5) (layer "F.Cu"))
    )`;

    const res = generateKiCadFabDrawing(noOutlineBoard, { date: "2026-12-01" });
    assert(res.boardWidthMm > 20, "Fallback width should span pads to segment end");
    assert(res.boardHeightMm > 12, "Fallback height should span pads to segment end");
    assertWellFormedXmlFragment(res.fabDrawingSvg);
    assertWellFormedXmlFragment(res.assemblyDrawingSvg);
  });
});

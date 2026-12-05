// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildPcb3dScene } from "@modelscript/eda/ecad";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const GENERIC_STM32_KICAD_PCB = `(kicad_pcb (version 20240108) (generator "pcbnew")
  (general (thickness 1.6))
  (title_block
    (title "STM32 Flight Controller")
    (rev "2.1")
  )
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "+3V3")
  (net 3 "USB_DM")
  (net 4 "OSC_IN")
  ;; Rounded-corner rectangle Edge.Cuts (40x30 mm centered at 120,100) + interior routed slot hole
  (gr_line (start 104 85) (end 136 85) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 136 85) (mid 138.83 86.17) (end 140 89) (layer "Edge.Cuts") (width 0.1))
  (gr_line (start 140 89) (end 140 111) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 140 111) (mid 138.83 113.83) (end 136 115) (layer "Edge.Cuts") (width 0.1))
  (gr_line (start 136 115) (end 104 115) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 104 115) (mid 101.17 113.83) (end 100 111) (layer "Edge.Cuts") (width 0.1))
  (gr_line (start 100 111) (end 100 89) (layer "Edge.Cuts") (width 0.1))
  (gr_arc (start 100 89) (mid 101.17 86.17) (end 104 85) (layer "Edge.Cuts") (width 0.1))
  (gr_rect (start 125 97) (end 129 103) (layer "Edge.Cuts") (width 0.1))

  ;; Silkscreen & bare-copper text (including title_block revision substitution)
  (gr_text "FC REV \${REVISION}" (at 120 88 0) (layer "F.SilkS") (effects (font (size 1.5 1.5) (thickness 0.25))))
  (gr_text "GND SHIELD" (at 120 112 0) (layer "B.Mask") (effects (font (size 1.4 1.4) (thickness 0.25)) (justify mirror)))

  ;; Primary LQFP-48 MCU with rotated pads + visible reference + hidden value
  (footprint "Package_QFP:LQFP-48_7x7mm_P0.5mm" (layer "F.Cu") (at 120 100 45)
    (property "Reference" "U1" (at 0 -5.5 0) (layer "F.SilkS") (effects (font (size 1.0 1.0) (thickness 0.15))))
    (property "Value" "STM32F411CE" (at 0 5.5 0) (layer "F.SilkS") (effects (font (size 1.0 1.0)) (hide yes)))
    (fp_rect (start -3.5 -3.5) (end 3.5 3.5) (layer "F.Fab"))
    (pad "1" smd roundrect (at -4.3 -2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
    (pad "12" smd roundrect (at -4.3 2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "13" smd roundrect (at -2.75 4.3 135) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 4 "OSC_IN"))
    (pad "24" smd roundrect (at 2.75 4.3 135) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "25" smd roundrect (at 4.3 2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 3 "USB_DM"))
    (pad "36" smd roundrect (at 4.3 -2.75 45) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
    (pad "37" smd roundrect (at 2.75 -4.3 135) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "48" smd roundrect (at -2.75 -4.3 135) (size 1.2 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
  )

  ;; QFN-16 IMU
  (footprint "Package_DFN_QFN:QFN-16_3x3mm_P0.5mm" (layer "F.Cu") (at 110 93)
    (property "Reference" "U2")
    (property "Value" "ICM42688")
    (pad "1" smd rect (at -1.45 -0.75) (size 0.8 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
    (pad "8" smd rect (at 0.75 1.45 90) (size 0.8 0.3) (layers "F.Cu" "F.Mask") (net 1 "GND"))
    (pad "9" smd rect (at 1.45 0.75) (size 0.8 0.3) (layers "F.Cu" "F.Mask") (net 2 "+3V3"))
    (pad "17" smd rect (at 0 0) (size 1.7 1.7) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )

  ;; SOIC-8 Flash
  (footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (layer "F.Cu") (at 110 107)
    (property "Reference" "U3")
    (property "Value" "W25Q128")
    (pad "1" smd roundrect (at -2.47 -1.9) (size 1.5 0.6) (layers "F.Cu") (net 2 "+3V3"))
    (pad "4" smd roundrect (at -2.47 1.9) (size 1.5 0.6) (layers "F.Cu") (net 1 "GND"))
    (pad "5" smd roundrect (at 2.47 1.9) (size 1.5 0.6) (layers "F.Cu") (net 2 "+3V3"))
    (pad "8" smd roundrect (at 2.47 -1.9) (size 1.5 0.6) (layers "F.Cu") (net 2 "+3V3"))
  )

  ;; SOT-223 LDO Regulator
  (footprint "Package_TO_SOT_SMD:SOT-223-3_TabPin2" (layer "F.Cu") (at 131 92)
    (property "Reference" "U4")
    (property "Value" "AMS1117-3.3")
    (pad "1" smd rect (at -3.15 -2.3) (size 2.0 1.0) (layers "F.Cu") (net 1 "GND"))
    (pad "2" smd rect (at 3.15 0) (size 2.0 3.3) (layers "F.Cu") (net 2 "+3V3"))
    (pad "3" smd rect (at -3.15 2.3) (size 2.0 1.0) (layers "F.Cu") (net 2 "+3V3"))
  )

  ;; USB-C Connector at right edge
  (footprint "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12" (layer "F.Cu") (at 137 100 90)
    (property "Reference" "J1")
    (property "Value" "USB_C")
    (pad "S1" thru_hole oval (at -4.32 0) (size 1.2 2.1) (drill oval 0.6 1.5) (layers "*.Cu" "*.Mask") (net 1 "GND"))
    (pad "S2" thru_hole oval (at 4.32 0) (size 1.2 2.1) (drill oval 0.6 1.5) (layers "*.Cu" "*.Mask") (net 1 "GND"))
    (pad "A6" smd rect (at -0.25 3.15) (size 0.3 1.1) (layers "F.Cu") (net 3 "USB_DM"))
  )

  ;; SMD Aluminum Electrolytic Capacitor
  (footprint "Capacitor_SMD:CP_Elec_6.3x7.7" (layer "F.Cu") (at 131 108)
    (property "Reference" "C1")
    (property "Value" "47uF")
    (pad "1" smd rect (at -2.1 0) (size 2.4 1.6) (layers "F.Cu") (net 2 "+3V3"))
    (pad "2" smd rect (at 2.1 0) (size 2.4 1.6) (layers "F.Cu") (net 1 "GND"))
  )

  ;; SMD Crystal + Green LED
  (footprint "Crystal:Crystal_SMD_3225-4Pin_3.2x2.5mm" (layer "F.Cu") (at 119 110)
    (property "Reference" "Y1")
    (property "Value" "8MHz")
    (pad "1" smd rect (at -1.1 -0.85) (size 1.2 0.9) (layers "F.Cu") (net 4 "OSC_IN"))
    (pad "2" smd rect (at 1.1 0.85) (size 1.2 0.9) (layers "F.Cu") (net 1 "GND"))
  )
  (footprint "LED_SMD:LED_0805_2012Metric" (layer "F.Cu") (at 125 90)
    (property "Reference" "D1")
    (property "Value" "GREEN")
    (pad "1" smd rect (at -1.0 0) (size 1.0 1.2) (layers "F.Cu") (net 2 "+3V3"))
    (pad "2" smd rect (at 1.0 0) (size 1.0 1.2) (layers "F.Cu") (net 1 "GND"))
  )

  ;; Bottom-Side (B.Cu) Passives & SOT-23
  (footprint "Capacitor_SMD:C_0603_1608Metric" (layer "B.Cu") (at 120 100)
    (property "Reference" "C2")
    (property "Value" "100nF")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "B.Cu" "B.Mask") (net 2 "+3V3"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "B.Cu" "B.Mask") (net 1 "GND"))
  )
  (footprint "Package_TO_SOT_SMD:SOT-23" (layer "B.Cu") (at 114 100)
    (property "Reference" "Q1")
    (property "Value" "BSS138")
    (pad "1" smd rect (at -1.1 -0.95) (size 0.8 0.6) (layers "B.Cu" "B.Mask") (net 1 "GND"))
    (pad "2" smd rect (at -1.1 0.95) (size 0.8 0.6) (layers "B.Cu" "B.Mask") (net 2 "+3V3"))
    (pad "3" smd rect (at 1.1 0) (size 0.8 0.6) (layers "B.Cu" "B.Mask") (net 4 "OSC_IN"))
  )

  ;; Traces, Arcs, Vias, and Filled Copper Pour
  (segment (start 124 100) (end 131 100) (width 0.25) (layer "F.Cu") (net 3))
  (arc (start 131 100) (mid 134 100.5) (end 136 102) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 120 100) (end 114 100) (width 0.25) (layer "B.Cu") (net 4))
  (via (at 124 100) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
  (zone (net 1) (net_name "GND") (layer "B.Cu")
    (polygon (pts (xy 102 87) (xy 138 87) (xy 138 113) (xy 102 113)))
    (filled_polygon (layer "B.Cu") (pts (xy 102 87) (xy 138 87) (xy 138 113) (xy 102 113)))
  )
)`;

const CIRCULAR_SENSOR_KICAD_PCB = `(kicad_pcb (version 20240108) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (gr_circle (center 50 50) (end 65 50) (layer "Edge.Cuts") (width 0.1))
  (footprint "Package_BGA:BGA-16_3x3mm_Layout4x4_P0.5mm" (layer "F.Cu") (at 50 50)
    (property "Reference" "U1")
    (property "Value" "VL53L5CX")
    (pad "A1" smd circle (at -0.75 -0.75) (size 0.28 0.28) (layers "F.Cu"))
    (pad "D1" smd circle (at 0.75 -0.75) (size 0.28 0.28) (layers "F.Cu"))
    (pad "A4" smd circle (at -0.75 0.75) (size 0.28 0.28) (layers "F.Cu"))
    (pad "D4" smd circle (at 0.75 0.75) (size 0.28 0.28) (layers "F.Cu"))
  )
)`;

describe("Generic Multi-Layer & Curved-Outline KiCad -> WASM 3D PCBA Pipeline", () => {
  it("parses and renders a double-sided F.Cu/B.Cu STM32 + USB-C KiCad board in WebAssembly", () => {
    const board = parseKiCadBoard(GENERIC_STM32_KICAD_PCB);
    assert.ok(
      board.outline.length > 8,
      `Expected tessellated rounded-corner outline, got ${board.outline.length} vertices`,
    );
    assert.ok(board.outlineHoles && board.outlineHoles.length === 1, "Expected 1 interior Edge.Cuts slot cutout");
    assert.ok(board.graphicTexts && board.graphicTexts.some((t) => t.text === "FC REV 2.1"));
    assert.ok(board.graphicTexts && board.graphicTexts.some((t) => t.text === "GND SHIELD" && t.layer === "B.Mask"));
    assert.ok(board.graphicTexts && board.graphicTexts.some((t) => t.text === "U1"));
    assert.ok(
      board.graphicTexts && !board.graphicTexts.some((t) => t.text === "STM32F411CE"),
      "Hidden footprint Value should not emit silkscreen",
    );

    const layout = kicadBoardToPcbLayout(board);
    assert.equal(layout.netlist.components.length, 10);
    assert.equal(layout.outline?.holes?.length, 1);
    assert.ok(layout.arcs && layout.arcs.length === 1);
    assert.ok(layout.zones.some((z) => z.filledPolygons && z.filledPolygons.length > 0));

    const scene = buildPcb3dScene(layout, { detailLevel: "high", solderMaskColor: "black" });
    const names = new Set(scene.components.map((c) => c.name));
    assert.ok(names.has("PCB_Substrate_FR4"));
    assert.ok(names.has("Copper_Traces_Top"));
    assert.ok(names.has("Copper_Traces_Bottom"));
    assert.ok(names.has("DIP_And_IC_Packages"));
    assert.ok(names.has("ENIG_Gold_Pads_And_Fingers"));
    assert.ok(names.has("Tinned_Leads_And_Vias"));
    assert.ok(names.has("Silkscreen_And_IC_Markings"));
    assert.ok(names.has("LED_Indicator_Green"));

    // Verify B.Cu bottom components (C2, Q1) protrude below -boardH/2
    let minY = Infinity;
    let maxY = -Infinity;
    for (const comp of scene.components) {
      const v = comp.proceduralMesh.vertices;
      for (let i = 0; i < v.length; i += 3) {
        assert.ok(Number.isFinite(v[i]!) && Number.isFinite(v[i + 1]!) && Number.isFinite(v[i + 2]!));
        if (v[i + 1]! < minY) minY = v[i + 1]!;
        if (v[i + 1]! > maxY) maxY = v[i + 1]!;
      }
    }
    const boardHalfH = (1.6 * scene.stats.scale) / 2;
    assert.ok(minY < -boardHalfH * 1.4, `Expected B.Cu components below -${boardHalfH}, got minY=${minY}`);
    assert.ok(maxY > boardHalfH * 3, `Expected THT/SMD parts above +${boardHalfH}, got maxY=${maxY}`);

    assert.ok(scene.tour && scene.tour.stops.length >= 6);
    assert.ok(scene.callouts.length >= 3);
    assert.ok(scene.callouts.some((c) => c.code === "U1" || c.code === "J1"));
  });

  it("renders TO-220-3_Vertical 7805 upright rather than forcing horizontal orientation", () => {
    const verticalRegulatorPcb = `(kicad_pcb (version 20240108) (generator "pcbnew")
      (layers (0 "F.Cu" signal) (44 "Edge.Cuts" user))
      (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
      (footprint "Package_TO_SOT_THT:TO-220-3_Vertical" (layer "F.Cu") (at 20 15)
        (property "Reference" "VR1")
        (property "Value" "LM7805")
        (pad "1" thru_hole rect (at -2.54 0) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 0 0) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
        (pad "3" thru_hole circle (at 2.54 0) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
      )
    )`;
    const scene = buildPcb3dScene(kicadBoardToPcbLayout(parseKiCadBoard(verticalRegulatorPcb)));
    const ic = scene.components.find((c) => c.name === "Tinned_Leads_And_Vias");
    assert.ok(ic);
    let maxY = -Infinity;
    for (let i = 1; i < ic.proceduralMesh.vertices.length; i += 3) {
      if (ic.proceduralMesh.vertices[i]! > maxY) maxY = ic.proceduralMesh.vertices[i]!;
    }
    assert.ok(
      maxY > 12 * scene.stats.scale,
      `Expected upright TO-220 height > 12mm scaled, got ${maxY / scene.stats.scale}mm`,
    );
  });

  it("grounds radial ceramic caps on wire leads and sizes wide-pitch poly/tubular caps accurately", () => {
    const capBoard = `(kicad_pcb (version 20240108) (generator "pcbnew")
      (layers (0 "F.Cu" signal) (44 "Edge.Cuts" user))
      (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
      (footprint "Capacitor_THT:C_Disc_D5.0mm_W2.5mm_P5.00mm" (layer "F.Cu") (at 15 20)
        (property "Reference" "C1")
        (property "Value" "100nF")
        (pad "1" thru_hole circle (at -2.5 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 2.5 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
      )
      (footprint "Custom:CAPACITOR_RADIAL_P13.97_L9.9_D3.6" (layer "F.Cu") (at 35 20)
        (property "Reference" "C2")
        (property "Value" "10nF")
        (pad "1" thru_hole circle (at -6.985 0) (size 1.8 1.8) (drill 0.8) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 6.985 0) (size 1.8 1.8) (drill 0.8) (layers "*.Cu"))
      )
      (footprint "Custom:CAP_POLY_100V_TH_P5.08_and_P12.07mm" (layer "F.Cu") (at 45 30)
        (property "Reference" "C3")
        (property "Value" "220nF")
        (pad "1" thru_hole circle (at -6.035 0) (size 1.8 1.8) (drill 0.8) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 6.035 0) (size 1.8 1.8) (drill 0.8) (layers "*.Cu"))
      )
      (footprint "Custom:Q_NPN_ECB" (layer "F.Cu") (at 22 30)
        (property "Reference" "Q2")
        (property "Value" "2N3904")
        (pad "1" thru_hole circle (at -2.54 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
        (pad "3" thru_hole circle (at 2.54 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
      )
      (footprint "Diode_THT:Diode_Bridge_Round_D9.0mm" (layer "F.Cu") (at 52 10)
        (property "Reference" "BR1")
        (property "Value" "DF04M")
        (pad "1" thru_hole circle (at -2.54 -2.54) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 2.54 -2.54) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
        (pad "3" thru_hole circle (at 2.54 2.54) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
        (pad "4" thru_hole circle (at -2.54 2.54) (size 1.8 1.8) (drill 1.0) (layers "*.Cu"))
      )
    )`;
    const scene = buildPcb3dScene(kicadBoardToPcbLayout(parseKiCadBoard(capBoard)));
    const s = scene.stats.scale;
    const topY = 0.8 * s;

    const ceramic = scene.components.find((c) => c.name === "Ceramic_Radial_Capacitors");
    assert.ok(ceramic, "Expected grounded Ceramic_Radial_Capacitors for C1");
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 1; i < ceramic.proceduralMesh.vertices.length; i += 3) {
      const y = ceramic.proceduralMesh.vertices[i]!;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    assert.ok(minY <= topY + 1.0 * s, `Expected ceramic bottom near board top (+${topY / s}mm), got ${minY / s}mm`);
    assert.ok(maxY <= topY + 7.5 * s, `Expected ceramic top <= 7.5mm above board, got ${(maxY - topY) / s}mm`);

    // Q_NPN_ECB + Bridge BR1 must stay compact (height <= 7.5mm above board, NOT 16.5mm TO-220 tab)
    const ic = scene.components.find((c) => c.name === "DIP_And_IC_Packages");
    assert.ok(ic);
    let icMaxY = -Infinity;
    for (let i = 1; i < ic.proceduralMesh.vertices.length; i += 3) {
      if (ic.proceduralMesh.vertices[i]! > icMaxY) icMaxY = ic.proceduralMesh.vertices[i]!;
    }
    assert.ok(
      icMaxY <= topY + 7.5 * s,
      `Expected Q_NPN_ECB & BR1 height <= 7.5mm above board, got ${(icMaxY - topY) / s}mm`,
    );

    const boxRed = scene.components.find((c) => c.name === "Film_Red_Box_Capacitors");
    assert.ok(boxRed, "Expected POLY/220nF C3 rendered as red box film capacitor");
    const axialFilm = scene.components.find((c) => c.name === "Film_Yellow_Components");
    assert.ok(axialFilm, "Expected wide L9.9_D3.6 C2 rendered as horizontal tubular film capacitor");
  });

  it("tessellates a circular gr_circle Edge.Cuts coin-sensor KiCad board in WASM", () => {
    const board = parseKiCadBoard(CIRCULAR_SENSOR_KICAD_PCB);
    assert.ok(board.outline.length >= 32, `Expected circular outline >=32 pts, got ${board.outline.length}`);
    const layout = kicadBoardToPcbLayout(board);
    const scene = buildPcb3dScene(layout, { detailLevel: "medium" });
    const sub = scene.components.find((c) => c.name === "PCB_Substrate_FR4");
    assert.ok(sub && sub.proceduralMesh.vertices.length >= 32 * 6);
    assert.ok(sub.proceduralMesh.indices.length > 0);
  });

  it("enforces pure SE(3) WASM kernel naming and supports KiCad (model ...), .wrl assets, and F.Fab silhouettes", () => {
    const kernelSrc = fs.readFileSync(path.join(repoRoot, "packages/cad/assembly/pcb_kernel.ts"), "utf8");
    const wrapperSrc = fs.readFileSync(path.join(repoRoot, "packages/cad/src/ecad/pcb-wasm.ts"), "utf8");
    for (const legacy of [
      "pcb_add_horiz_cylinder",
      "pcb_add_dipped_blob",
      "pcb_add_axial_lead",
      "pcb_add_box",
      "pcb_add_frustum",
    ]) {
      assert.equal(kernelSrc.includes(legacy), false, `Found legacy axis-locked primitive ${legacy} in pcb_kernel.ts`);
      assert.equal(wrapperSrc.includes(legacy), false, `Found legacy axis-locked primitive ${legacy} in pcb-wasm.ts`);
    }
    assert.ok(kernelSrc.includes("export function cad_add_oriented_box"));
    assert.ok(kernelSrc.includes("export function cad_add_frustum_segment"));
    assert.ok(kernelSrc.includes("export function cad_sweep_polyline_tube"));
    assert.ok(kernelSrc.includes("export function cad_extrude_polygon_3d"));

    const wrlText = `#VRML V2.0 utf8
Shape {
  appearance Appearance {
    material Material { diffuseColor 0.85 0.72 0.20 }
  }
  geometry IndexedFaceSet {
    coord Coordinate {
      point [
        -1.0 -1.0 0.0,
         1.0 -1.0 0.0,
         1.0  1.0 0.0,
        -1.0  1.0 0.0,
         0.0  0.0 2.0
      ]
    }
    coordIndex [
      0, 1, 2, 3, -1,
      0, 1, 4, -1,
      1, 2, 4, -1,
      2, 3, 4, -1,
      3, 0, 4, -1
    ]
  }
}`;

    const customBoard = `(kicad_pcb (version 20240108) (generator "pcbnew")
      (layers (0 "F.Cu" signal) (44 "Edge.Cuts" user))
      (gr_rect (start 0 0) (end 50 40) (layer "Edge.Cuts") (width 0.1))
      (footprint "UserLib:CustomRadialCap" (layer "F.Cu") (at 15 20)
        (property "Reference" "C1")
        (property "Value" "47uF")
        (pad "1" thru_hole circle (at -1.25 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
        (pad "2" thru_hole circle (at 1.25 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
        (model "\${KICAD8_3DMODEL_DIR}/Capacitor_THT.3dshapes/C_Radial_D6.3mm_H11.0mm_P2.50mm.wrl"
          (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))
      )
      (footprint "UserLib:CustomPolygonPart" (layer "F.Cu") (at 35 20)
        (property "Reference" "SW1")
        (property "Value" "CUSTOM_SHAPE")
        (fp_poly (pts (xy -4 -3) (xy 4 -3) (xy 5 0) (xy 4 3) (xy -4 3)) (layer "F.Fab"))
        (model "\${KIPRJMOD}/3d/CustomSwitch.wrl"
          (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))
      )
    )`;

    const board = parseKiCadBoard(customBoard);
    assert.equal(board.footprints[0]?.models3d?.[0]?.path.endsWith("C_Radial_D6.3mm_H11.0mm_P2.50mm.wrl"), true);
    assert.ok(board.footprints[1]?.fabPolygon && board.footprints[1].fabPolygon.length === 5);

    const layout = kicadBoardToPcbLayout(board);
    const scene = buildPcb3dScene(layout, {
      detailLevel: "medium",
      modelAssets: { "3d/CustomSwitch.wrl": wrlText },
    });
    const s = scene.stats.scale;
    const topY = 0.8 * s;

    // C1 height should reflect H11.0mm from its (model ...) path
    const radialMesh = scene.components.find((c) => c.name === "Electrolytic_Radial_Blue");
    assert.ok(radialMesh, "Expected C1 classified from (model ...) .3dshapes path");
    let radialMaxY = -Infinity;
    for (let i = 1; i < radialMesh.proceduralMesh.vertices.length; i += 3) {
      if (radialMesh.proceduralMesh.vertices[i]! > radialMaxY) radialMaxY = radialMesh.proceduralMesh.vertices[i]!;
    }
    assert.ok(
      radialMaxY > topY + 10.0 * s,
      `Expected C1 height >= 10mm from H11.0mm model path, got ${(radialMaxY - topY) / s}mm`,
    );

    // External .wrl model mesh emitted for SW1
    assert.ok(
      scene.components.some((c) => c.name.startsWith("External_CAD_Model_")),
      "Expected external VRML97 .wrl model mesh in scene",
    );
  });
});

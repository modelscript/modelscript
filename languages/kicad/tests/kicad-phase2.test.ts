// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { buildKiCadBoardSiPiSpice, exportKiCadSchematicToSpice } from "../src/dae/dae-lower.js";
import { exportToKiCadPcb } from "../src/export.js";
import { lintKiCadSchematic } from "../src/lints/index.js";
import { resolveKiCadHover } from "../src/lsp.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { kicadProjectToDesignRules, parseKiCadProject } from "../src/project.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("@modelscript/kicad — Phase 2 Parity Features", () => {
  it("parses .kicad_pro project files and projects rules onto DesignRules", () => {
    const buckProPath = path.resolve(__dirname, "../examples/04-buck-converter-power-board/buck.kicad_pro");
    const buckProSrc = fs.readFileSync(buckProPath, "utf-8");
    const proj = parseKiCadProject(buckProSrc);

    assert.strictEqual(proj.diagnostics.length, 0);
    assert.strictEqual(proj.filename, "buck.kicad_pro");
    assert.strictEqual(proj.rules.minTrackWidth, 0.2);
    assert.strictEqual(proj.rules.minClearance, 0.2);
    assert.strictEqual(proj.rules.minViaDiameter, 0.6);

    const drcRules = kicadProjectToDesignRules(proj);
    assert.strictEqual(drcRules.minTraceWidth, 0.2);
    assert.strictEqual(drcRules.minClearance, 0.2);

    const withNetClass = parseKiCadProject(
      JSON.stringify({
        meta: { filename: "test.kicad_pro", version: 1 },
        board: {
          design_settings: { rules: { min_clearance: 0.15, min_track_width: 0.18, min_copper_edge_clearance: 0.3 } },
        },
        net_settings: { classes: [{ name: "Power", clearance: 0.4, track_width: 0.8 }] },
      }),
    );
    assert.strictEqual(withNetClass.netClasses.length, 1);
    assert.strictEqual(withNetClass.netClasses[0]?.trackWidth, 0.8);
    assert.strictEqual(kicadProjectToDesignRules(withNetClass).boardEdgeClearance, 0.3);

    const bad = parseKiCadProject("{not valid json");
    assert.strictEqual(bad.diagnostics[0]?.code, "K1001");
  });

  it("resolves (extends ...) symbol inheritance and (instances ...) hierarchical annotations", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "MyLib:BaseOpAmp"
          (symbol "BaseOpAmp_1_1"
            (pin input line (at -5 2.54 0) (length 1) (name "+") (number "3"))
            (pin input line (at -5 -2.54 0) (length 1) (name "-") (number "2"))
            (pin output line (at 5 0 180) (length 1) (name "~") (number "1"))
          )
        )
        (symbol "MyLib:PrecisionOpAmp"
          (extends "BaseOpAmp")
        )
      )
      (symbol (lib_id "MyLib:PrecisionOpAmp") (at 50 50 0)
        (property "Reference" "U?")
        (property "Value" "OPA211")
        (instances
          (project "amp"
            (path "/sheet1"
              (reference "U42")
              (unit 1)
            )
          )
        )
      )
    )`);

    assert.strictEqual(sch.diagnostics.length, 0);
    assert.strictEqual(sch.symbols[0]?.refDes, "U42");
    assert.strictEqual(sch.symbols[0]?.unit, 1);
    assert.strictEqual(sch.symbols[0]?.pins.length, 3);
    assert.strictEqual(sch.symbols[0]?.instances?.[0]?.reference, "U42");
  });

  it("detects unannotated refdes (K2004), pin-matrix conflict (K3004), undriven input (K3005), and connected no_connect (K3006)", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Logic:Out" (symbol "Out_1_1" (pin output line (at 0 0 0) (length 1) (name "Y") (number "1"))))
        (symbol "Logic:OC" (symbol "OC_1_1" (pin open_collector line (at 0 0 0) (length 1) (name "OC") (number "1"))))
        (symbol "Logic:In" (symbol "In_1_1" (pin input line (at 0 0 0) (length 1) (name "A") (number "1"))))
      )
      (symbol (lib_id "Logic:Out") (at 10 10 0) (property "Reference" "U1") (property "Value" "DRV"))
      (symbol (lib_id "Logic:OC") (at 20 10 0) (property "Reference" "U2") (property "Value" "OC"))
      (symbol (lib_id "Logic:In") (at 10 30 0) (property "Reference" "U3") (property "Value" "IN1"))
      (symbol (lib_id "Logic:In") (at 20 30 0) (property "Reference" "U?") (property "Value" "IN2"))
      (wire (pts (xy 10 10) (xy 20 10)))
      (wire (pts (xy 10 30) (xy 20 30)))
      (no_connect (at 10 10))
    )`);

    const codes = new Set(lintKiCadSchematic(sch).map((d) => d.code));
    assert(codes.has("K2004"), "Expected K2004 for unannotated U?");
    assert(codes.has("K3004"), "Expected K3004 for output + open_collector conflict");
    assert(codes.has("K3005"), "Expected K3005 for undriven input net");
    assert(codes.has("K3006"), "Expected K3006 for no_connect on connected pin");
  });

  it("exports Q/M/J active SPICE devices, Sim.Params waveforms, and driver-aware parasitic splicing", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:R" (symbol "R_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "~") (number "2"))
        ))
        (symbol "Transistor_BJT:Q_NPN_CBE" (symbol "Q_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "C") (number "1"))
          (pin passive line (at -5 0 0) (length 1) (name "B") (number "2"))
          (pin passive line (at 0 -5 90) (length 1) (name "E") (number "3"))
        ))
        (symbol "Transistor_FET:NMOS" (symbol "M_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "D") (number "1"))
          (pin passive line (at -5 0 0) (length 1) (name "G") (number "2"))
          (pin passive line (at 0 -5 90) (length 1) (name "S") (number "3"))
        ))
        (symbol "Simulation_SPICE:VSOURCE" (symbol "V_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "+") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "-") (number "2"))
        ))
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
      )
      (symbol (lib_id "Device:R") (at 30 15 90) (property "Reference" "R1") (property "Value" "1k"))
      (symbol (lib_id "Transistor_BJT:Q_NPN_CBE") (at 50 20 0)
        (property "Reference" "Q1") (property "Value" "2N2222") (property "Sim.Pins" "1=E 2=B 3=C"))
      (symbol (lib_id "Transistor_FET:NMOS") (at 70 20 0) (property "Reference" "M1") (property "Value" "2N7002"))
      (symbol (lib_id "Simulation_SPICE:VSOURCE") (at 10 20 0)
        (property "Reference" "V1") (property "Value" "5V")
        (property "Sim.Params" "type=\\"sin\\" offset=\\"0\\" amplitude=\\"3.3\\" freq=\\"10k\\""))
      (symbol (lib_id "power:GND") (at 10 25 0) (property "Reference" "#PWR1") (property "Value" "GND"))
      (symbol (lib_id "power:GND") (at 50 15 0) (property "Reference" "#PWR2") (property "Value" "GND"))
      (symbol (lib_id "power:GND") (at 70 25 0) (property "Reference" "#PWR3") (property "Value" "GND"))
      (wire (pts (xy 10 15) (xy 25 15)))
      (label "VIN" (at 10 15 0))
      (label "VB" (at 35 15 0))
      (wire (pts (xy 35 15) (xy 45 20)))
      (wire (pts (xy 50 25) (xy 70 15)))
      (wire (pts (xy 50 25) (xy 65 20)))
      (label "VC" (at 50 25 0))
    )`);

    const board = parseKiCadBoard(
      `(kicad_pcb (version 20240108) (net 0 "") (net 1 "VIN") (segment (start 0 0) (end 25 0) (width 0.25) (layer "F.Cu") (net 1)))`,
    );
    const spice = exportKiCadSchematicToSpice(sch, "ActiveTest", { board });

    // Even though R1 appears BEFORE V1 in the schematic, V1 is the source so V1 gets VIN_drv
    assert(spice.includes("V1 VIN_drv 0 SIN(0 3.3 10k)"), `Expected V1 as driver with SIN, got:\n${spice}`);
    assert(spice.includes("R1 VIN VB 1k"), `Expected R1 on far side of VIN, got:\n${spice}`);
    // Q1 had Sim.Pins "1=E 2=B 3=C" so C=pin3(VC), B=pin2(VB), E=pin1(0)
    assert(spice.includes("Q1 VC VB 0 QNPN_DEFAULT"), `Expected Sim.Pins CBE order, got:\n${spice}`);
    assert(spice.includes("M1 VC VC 0 0 MNMOS_DEFAULT"), `Expected 4-node MOSFET line, got:\n${spice}`);
    assert(spice.includes(".MODEL QNPN_DEFAULT NPN("));
    assert(spice.includes(".MODEL MNMOS_DEFAULT NMOS("));
  });

  it("computes order-independent MST unrouted lengths, caches segment/via hover, and exports filled_polygon zones", () => {
    const mkUnrouted = (coords: [number, number][]) =>
      parseKiCadBoard(`(kicad_pcb (version 20240108) (net 0 "") (net 1 "CLK")
        ${coords
          .map(
            ([x, y], i) =>
              `(footprint "R_0603" (layer "F.Cu") (at ${x} ${y}) (property "Reference" "R${i + 1}") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "CLK")))`,
          )
          .join("\n")}
      )`);
    const a = buildKiCadBoardSiPiSpice(
      mkUnrouted([
        [0, 0],
        [30, 0],
        [10, 0],
      ]),
    );
    const b = buildKiCadBoardSiPiSpice(
      mkUnrouted([
        [0, 0],
        [10, 0],
        [30, 0],
      ]),
    );
    assert.strictEqual(a.selectedNets[0]?.totalLengthMm, 30);
    assert.strictEqual(b.selectedNets[0]?.totalLengthMm, 30);

    const pcbSrc = `(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "SIG")
      (segment (start 0 0) (end 10 0) (width 0.25) (layer "F.Cu") (net 1))
      (via (at 10 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
      (zone (net 1) (net_name "SIG") (layer "B.Cu")
        (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))
        (filled_polygon (layer "B.Cu") (pts (xy 1 1) (xy 19 1) (xy 19 19) (xy 1 19)))
      )
    )`;
    const board = parseKiCadBoard(pcbSrc);
    const segOffset = pcbSrc.indexOf("(segment") + 4;
    const viaOffset = pcbSrc.indexOf("(via") + 2;
    assert(resolveKiCadHover(board, segOffset)?.markdown.includes("Trace Segment"));
    assert(resolveKiCadHover(board, viaOffset)?.markdown.includes("Via"));

    const exported = exportToKiCadPcb(kicadBoardToPcbLayout(board));
    assert(exported.includes('(filled_polygon (layer "B.Cu")'));
    const reparsed = parseKiCadBoard(exported);
    assert.strictEqual(reparsed.zones[0]?.filledPolygons?.length, 1);
  });
});

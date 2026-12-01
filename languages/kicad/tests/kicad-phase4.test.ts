// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { exportKiCadSchematicToSpice } from "../src/dae/dae-lower.js";
import { exportToKiCadPcb } from "../src/export.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { evaluateKiCadDruCondition, parseKiCadDru, resolveKiCadDruRulesForContext } from "../src/project.js";
import { extractSchematicNetlist } from "../src/schematic-netlist.js";

describe("@modelscript/kicad — Phase 4 Parity Features", () => {
  it("exports X subcircuits with Sim.Library/Sim.Name/Sim.Pins, .INCLUDE fallback, and custom .MODEL", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Amplifier_Operational:LM358"
          (symbol "LM358_1_1"
            (pin output line (at 5 0 180) (length 1) (name "OUT") (number "1"))
            (pin input line (at -5 -2.54 0) (length 1) (name "-") (number "2"))
            (pin input line (at -5 2.54 0) (length 1) (name "+") (number "3"))
            (pin power_in line (at 0 -5 90) (length 1) (name "V-") (number "4"))
            (pin power_in line (at 0 5 270) (length 1) (name "V+") (number "8"))
          )
        )
        (symbol "Device:D" (symbol "D_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "K") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "A") (number "2"))
        ))
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
      )
      (symbol (lib_id "Amplifier_Operational:LM358") (at 30 30 0)
        (property "Reference" "U1")
        (property "Value" "LM358")
        (property "Sim.Device" "SUBCKT")
        (property "Sim.Name" "LM358_OPAMP")
        (property "Sim.Library" "libs/lm358.lib")
        (property "Sim.Pins" "3=1 2=2 8=3 4=4 1=5")
      )
      (symbol (lib_id "Device:D") (at 60 30 0)
        (property "Reference" "D1")
        (property "Value" "1N4148")
        (property "Sim.Name" "D1N4148")
        (property "Sim.Library" "libs/diodes.mod")
      )
      (symbol (lib_id "power:GND") (at 30 35 0) (property "Reference" "#PWR1") (property "Value" "GND"))
      (symbol (lib_id "power:GND") (at 60 25 0) (property "Reference" "#PWR2") (property "Value" "GND"))
      (label "INP" (at 25 27.46 0))
      (label "INN" (at 25 32.54 0))
      (label "VCC" (at 30 25 0))
      (label "VOUT" (at 35 30 0))
      (wire (pts (xy 35 30) (xy 60 35)))
    )`);

    const libs = {
      "lm358.lib": ".SUBCKT LM358_OPAMP inp inn vcc vee out\nR1 inp inn 1Meg\n.ENDS LM358_OPAMP",
      "diodes.mod": ".MODEL D1N4148 D(IS=2.52n N=1.752 RS=0.568)",
    };

    const spiceInlined = exportKiCadSchematicToSpice(sch, "OpAmpSubckt", { libraries: libs });
    // SPICE node order from Sim.Pins "3=1 2=2 8=3 4=4 1=5": pin3(INP), pin2(INN), pin8(VCC), pin4(0), pin1(VOUT)
    assert(spiceInlined.includes("XU1 INP INN VCC 0 VOUT LM358_OPAMP"), `Got:\n${spiceInlined}`);
    assert(spiceInlined.includes("D1 VOUT 0 D1N4148"), `Got:\n${spiceInlined}`);
    assert(spiceInlined.includes(".SUBCKT LM358_OPAMP"));
    assert(spiceInlined.includes(".MODEL D1N4148"));

    const spiceIncludes = exportKiCadSchematicToSpice(sch, "OpAmpInclude", { emitIncludeDirectives: true });
    assert(spiceIncludes.includes('.INCLUDE "libs/lm358.lib"'));
    assert(spiceIncludes.includes('.INCLUDE "libs/diodes.mod"'));
  });

  it("evaluates conditional .kicad_dru expressions and resolves context-specific DesignRules", () => {
    const dru = parseKiCadDru(`(version 1)
      (rule "Default Clearance"
        (constraint clearance (min 0.15mm))
      )
      (rule "High Voltage"
        (condition "A.NetClass == 'HV' && (A.Layer == 'F.*' || !A.inDiffPair('DP'))")
        (constraint clearance (min 0.5mm))
        (constraint track_width (min 0.4mm))
      )
    `);

    assert.strictEqual(
      evaluateKiCadDruCondition("A.NetClass == 'HV' && A.Layer == 'F.*'", { netClass: "HV", layer: "F.Cu" }),
      true,
    );
    assert.strictEqual(
      evaluateKiCadDruCondition("A.NetClass != 'HV' || A.inDiffPair('X')", { netClass: "HV", diffPair: false }),
      false,
    );

    const defRules = resolveKiCadDruRulesForContext(dru, { netClass: "Default", layer: "F.Cu" });
    assert.strictEqual(defRules.minClearance, 0.15);

    const hvRules = resolveKiCadDruRulesForContext(dru, { netClass: "HV", layer: "F.Cu", diffPair: false });
    assert.strictEqual(hvRules.minClearance, 0.5);
    assert.strictEqual(hvRules.minTraceWidth, 0.4);
  });

  it("parses gr_text_box, fp_text_box, and extended pad properties, and emits roundrect_rratio", () => {
    const pcb = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "SIG")
      (gr_text_box "BOARD NOTE" (start 5 5) (end 15 15) (layer "F.SilkS")
        (effects (font (size 1.2 1.2) (thickness 0.15)))
      )
      (footprint "Package_QFN:QFN-16" (layer "F.Cu") (at 30 30)
        (property "Reference" "U1") (property "Value" "IC")
        (fp_text_box "PIN1" (pts (xy -2 -2) (xy 2 -2) (xy 2 2) (xy -2 2)) (layer "F.SilkS")
          (effects (font (size 0.8 0.8) (thickness 0.12)))
        )
        (pad "1" smd roundrect (at -1 0) (size 0.8 0.4)
          (roundrect_rratio 0.25)
          (chamfer_ratio 0.1)
          (zone_connect 2)
          (thermal_bridge_width 0.3)
          (solder_mask_margin 0.05)
          (solder_paste_margin -0.02)
          (layers "F.Cu" "F.Mask")
          (net 1 "SIG")
        )
      )
    )`);

    assert.strictEqual(pcb.diagnostics.length, 0);
    assert.strictEqual(pcb.graphicTexts?.length, 2);
    const boardNote = pcb.graphicTexts?.find((t) => t.text === "BOARD NOTE");
    const pin1Note = pcb.graphicTexts?.find((t) => t.text === "PIN1");
    assert(boardNote, "Expected BOARD NOTE gr_text_box");
    assert.deepStrictEqual(boardNote.at, [10, 10]);
    assert(pin1Note, "Expected PIN1 fp_text_box");
    assert.deepStrictEqual(pin1Note.at, [30, 30]);

    const pad = pcb.footprints[0]?.pads[0];
    assert.strictEqual(pad?.roundrectRratio, 0.25);
    assert.strictEqual(pad?.chamferRatio, 0.1);
    assert.strictEqual(pad?.zoneConnect, 2);
    assert.strictEqual(pad?.thermalBridgeWidth, 0.3);
    assert.strictEqual(pad?.solderMaskMargin, 0.05);
    assert.strictEqual(pad?.solderPasteMargin, -0.02);

    const exported = exportToKiCadPcb(kicadBoardToPcbLayout(pcb));
    assert(exported.includes("(roundrect_rratio 0.25)"));
  });

  it("connects wires through bus_entry bridges and populates busNets in extractSchematicNetlist", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:R" (symbol "R_1_1"
          (pin passive line (at 0 3.81 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -3.81 90) (length 1) (name "~") (number "2"))
        ))
      )
      (symbol (lib_id "Device:R") (at 20 20 0) (property "Reference" "R1") (property "Value" "100"))
      (wire (pts (xy 20 16.19) (xy 25 16.19)))
      (bus_entry (at 25 16.19) (size 2.54 -2.54))
      (label "D0" (at 27.54 13.65 0))
      (bus (pts (xy 27.54 10) (xy 27.54 30)))
      (label "D[0..3]" (at 27.54 10 0))
    )`);

    const res = extractSchematicNetlist(sch);
    assert.strictEqual(res.pinNetMap.get("R1.1"), "D0");
    assert.deepStrictEqual(res.busNets?.["D[0..3]"], ["D0", "D1", "D2", "D3"]);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { verifySchematicPcbConsistency } from "../src/consistency.js";
import {
  backAnnotateModelicaToKiCad,
  formatSiToKiCadValue,
  parseModelicaParameterOverrides,
} from "../src/interop/modelica-backannotate.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

const COUPLED_SCH = `(kicad_sch
  (version 20231120)
  (lib_symbols
    (symbol "Device:R"
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "Device:C"
      (symbol "C_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "Device:L"
      (symbol "L_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "Mechanical:MountingHole"
      (symbol "MountingHole_1_1")
    )
  )
  (symbol (lib_id "Device:R") (at 50 50 0)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "Footprint" "Resistor_SMD:R_0603")
  )
  (symbol (lib_id "Device:C") (at 70 50 0)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (property "Footprint" "Capacitor_SMD:C_0603")
  )
  (symbol (lib_id "Device:L") (at 90 50 0)
    (property "Reference" "L1")
    (property "Value" "4.7uH")
    (property "Footprint" "Inductor_SMD:L_6030")
  )
  (symbol (lib_id "Mechanical:MountingHole") (at 110 50 0)
    (property "Reference" "H1")
    (property "Value" "MountingHole_3.2mm")
    (property "Footprint" "MountingHole:MountingHole_3.2mm_M3")
  )
  (label "VCC" (at 50 46.19 0))
  (label "SW" (at 50 53.81 0))
  (label "SW" (at 70 46.19 0))
  (label "GND" (at 70 53.81 0))
  (label "VCC" (at 90 46.19 0))
  (label "SW" (at 90 53.81 0))
)`;

const COUPLED_PCB = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "VCC")
  (net 2 "SW")
  (net 3 "GND")
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 20 20)
    (property "Reference" "R1")
    (property "Value" "10k")
    (fp_rect (start -1.5 -0.8) (end 1.5 0.8) (layer "F.CrtYd"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "SW"))
  )
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 32 20)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (fp_rect (start -1.5 -0.8) (end 1.5 0.8) (layer "F.CrtYd"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "SW"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 3 "GND"))
  )
  (footprint "Inductor_SMD:L_6030"
    (layer "F.Cu")
    (at 45 20)
    (property "Reference" "L1")
    (property "Value" "4.7uH")
    (pad "1" smd rect (at -2.0 0) (size 1.5 2.5) (layers "F.Cu") (net 1 "VCC"))
    (pad "2" smd rect (at 2.0 0) (size 1.5 2.5) (layers "F.Cu") (net 2 "SW"))
  )
  (footprint "MountingHole:MountingHole_3.2mm_M3"
    (layer "F.Cu")
    (at 5 5)
    (property "Reference" "H1")
    (property "Value" "MountingHole_3.2mm")
    (pad "1" np_thru_hole circle (at 0 0) (size 6.0 6.0) (drill 3.2) (layers "*.Cu" "*.Mask"))
  )
  (gr_rect (start 0 0) (end 80 50) (layer "Edge.Cuts") (width 0.1))
  (segment (start 20.8 20) (end 31.2 20) (width 0.4) (layer "F.Cu") (net 2))
  (segment (start 19.2 20) (end 43 20) (width 0.5) (layer "F.Cu") (net 1))
)`;

describe("@modelscript/kicad — Modelica -> KiCad Back-Annotation", () => {
  it("formats numeric SI values into compact KiCad engineering strings", () => {
    assert.strictEqual(formatSiToKiCadValue(4700, "R"), "4.7k");
    assert.strictEqual(formatSiToKiCadValue(10000, "R"), "10k");
    assert.strictEqual(formatSiToKiCadValue(220, "R"), "220");
    assert.strictEqual(formatSiToKiCadValue(1e6, "R"), "1M");
    assert.strictEqual(formatSiToKiCadValue(0.47, "R"), "470m");
    assert.strictEqual(formatSiToKiCadValue(0, "R"), "0");

    assert.strictEqual(formatSiToKiCadValue(1e-7, "C"), "100nF");
    assert.strictEqual(formatSiToKiCadValue(2.2e-7, "C"), "220nF");
    assert.strictEqual(formatSiToKiCadValue(1e-9, "C"), "1nF");
    assert.strictEqual(formatSiToKiCadValue(1e-6, "C"), "1uF");
    assert.strictEqual(formatSiToKiCadValue(10e-6, "C"), "10uF");
    assert.strictEqual(formatSiToKiCadValue(1e-12, "C"), "1pF");
    assert.strictEqual(formatSiToKiCadValue(4.7e-12, "C"), "4.7pF");
    assert.strictEqual(formatSiToKiCadValue(1e-3, "C"), "1mF");

    assert.strictEqual(formatSiToKiCadValue(4.7e-6, "L"), "4.7uH");
    assert.strictEqual(formatSiToKiCadValue(100e-9, "L"), "100nH");
    assert.strictEqual(formatSiToKiCadValue(2.2e-3, "L"), "2.2mH");
    assert.strictEqual(formatSiToKiCadValue(1.5, "L"), "1.5H");
  });

  it("parses Modelica parameter overrides across component-modifier and prefixed assignment styles", () => {
    const mo = `
      model BuckStageTuned
        // R1(R=99999) should be ignored
        Modelica.Electrical.Analog.Basic.Resistor R1(R=4700);
        Modelica.Electrical.Analog.Basic.Capacitor C1(T_ref=300, C=2.2e-7);
        parameter Real board_L1_L = 10e-6;
        parameter Real net_VCC_widthMm = 0.85;
        board.R2.value = "330";
      end BuckStageTuned;
    `;

    const updates = parseModelicaParameterOverrides(mo);
    assert.deepStrictEqual(updates, [
      { component: "R1", parameter: "R", value: 4700 },
      { component: "C1", parameter: "C", value: 2.2e-7 },
      { component: "L1", parameter: "L", value: 1e-5 },
      { component: "net_VCC", parameter: "widthMm", value: 0.85 },
      { component: "R2", parameter: "value", value: "330" },
    ]);
  });

  it("propagates R, C, and widthMm updates into both schematic and PCB with zero consistency diagnostics and valid blast radius", () => {
    const sch = parseKiCadSchematic(COUPLED_SCH);
    const board = parseKiCadBoard(COUPLED_PCB);

    const moOverrides = `
      Modelica.Electrical.Analog.Basic.Resistor R1(R = 4700);
      board.C1.C = 2.2e-7;
      parameter Real net_VCC_widthMm = 0.8;
    `;
    const updates = parseModelicaParameterOverrides(moOverrides);
    updates.push({ component: "R99", parameter: "R", value: 100 });

    const result = backAnnotateModelicaToKiCad({
      schematic: sch,
      board,
      updates,
      modelicaPrefix: "BuckStage",
    });

    // Originals must remain untouched
    assert.strictEqual(sch.symbols.find((s) => s.refDes === "R1")?.value, "10k");
    assert.strictEqual(board.footprints.find((f) => f.refDes === "R1")?.value, "10k");
    assert.strictEqual(board.segments.find((s) => s.netName === "VCC")?.width, 0.5);

    assert(result.updatedSchematic !== undefined);
    assert(result.updatedSchematicSource !== undefined);
    assert(result.updatedBoard !== undefined);
    assert(result.updatedBoardSource !== undefined);

    // Verify in-memory updated schematic & board values + properties["Value"]
    const updR1Sym = result.updatedSchematic.symbols.find((s) => s.refDes === "R1");
    const updC1Sym = result.updatedSchematic.symbols.find((s) => s.refDes === "C1");
    assert.strictEqual(updR1Sym?.value, "4.7k");
    assert.strictEqual(
      ((updR1Sym as unknown as Record<string, unknown>)["properties"] as Record<string, unknown>)["Value"],
      "4.7k",
    );
    assert.strictEqual(updC1Sym?.value, "220nF");

    const updR1Fp = result.updatedBoard.footprints.find((f) => f.refDes === "R1");
    const updC1Fp = result.updatedBoard.footprints.find((f) => f.refDes === "C1");
    assert.strictEqual(updR1Fp?.value, "4.7k");
    assert.strictEqual(
      ((updR1Fp as unknown as Record<string, unknown>)["properties"] as Record<string, unknown>)["Value"],
      "4.7k",
    );
    assert.strictEqual(updC1Fp?.value, "220nF");

    const vccSeg = result.updatedBoard.segments.find((s) => s.netName === "VCC");
    const swSeg = result.updatedBoard.segments.find((s) => s.netName === "SW");
    assert.strictEqual(vccSeg?.width, 0.8);
    assert.strictEqual(swSeg?.width, 0.4);

    // Applied and skipped update logs
    assert(result.appliedUpdates.some((u) => u.refDes === "R1" && u.from === "10k" && u.to === "4.7k"));
    assert(result.appliedUpdates.some((u) => u.refDes === "C1" && u.from === "100nF" && u.to === "220nF"));
    assert(result.appliedUpdates.some((u) => u.refDes === "VCC" && u.field === "widthMm" && u.to === "0.8"));
    assert.strictEqual(result.skippedUpdates.length, 1);
    assert.strictEqual(result.skippedUpdates[0]?.component, "R99");

    // Consistency must remain clean
    assert.strictEqual(result.consistencyDiagnosticsCount, 0);

    // Round-trip parse of exported .kicad_sch and .kicad_pcb sources
    const reparsedSch = parseKiCadSchematic(result.updatedSchematicSource);
    const reparsedBoard = parseKiCadBoard(result.updatedBoardSource);
    assert.strictEqual(reparsedSch.diagnostics.filter((d) => d.severity === "error").length, 0);
    assert.strictEqual(reparsedBoard.diagnostics.filter((d) => d.severity === "error").length, 0);
    assert.strictEqual(reparsedSch.symbols.find((s) => s.refDes === "R1")?.value, "4.7k");
    assert.strictEqual(reparsedSch.symbols.find((s) => s.refDes === "C1")?.value, "220nF");
    assert.strictEqual(reparsedBoard.footprints.find((f) => f.refDes === "R1")?.value, "4.7k");
    assert.strictEqual(reparsedBoard.footprints.find((f) => f.refDes === "C1")?.value, "220nF");
    assert.strictEqual(reparsedBoard.segments.find((s) => s.netName === "VCC")?.width, 0.8);
    assert.strictEqual(verifySchematicPcbConsistency(reparsedSch, reparsedBoard).length, 0);

    // Blast radius must capture changed refs, changed nets, Modelica bindings, and TGG links
    assert(result.blastRadius !== undefined);
    assert(result.blastRadius.changedRefs.includes("R1"));
    assert(result.blastRadius.changedRefs.includes("C1"));
    assert(result.blastRadius.changedNets.includes("VCC"));
    assert(result.blastRadius.impactedModelicaBindings.includes("BuckStage.R1.R"));
    assert(result.blastRadius.impactedModelicaBindings.includes("BuckStage.C1.C"));
    assert(result.blastRadius.impactedTggLinkIds.includes("sch_to_pcb_component:R1"));
    assert(result.blastRadius.impactedTggLinkIds.includes("sch_to_pcb_net:VCC"));
    assert(result.blastRadius.impactedTggLinkIds.includes("pcb_to_modelica:R1"));
    assert(result.blastRadius.recommendedChecks.length > 0);
  });
});

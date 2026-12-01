// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { verifySchematicPcbConsistency } from "../src/consistency.js";
import { exportToKiCadPcb } from "../src/export.js";
import {
  applyKiCadEcoToBoard,
  buildKiCadTggCorrespondences,
  computeKiCadBlastRadius,
  computeKiCadSchematicToBoardEco,
} from "../src/interop/kicad-tgg.js";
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

describe("@modelscript/kicad — TGG Digital Thread, Forward ECO & Blast Radius", () => {
  it("builds cross-domain TGG correspondences across schematic, PCB, Modelica SI bindings, and MCAD anchors", () => {
    const sch = parseKiCadSchematic(COUPLED_SCH);
    const board = parseKiCadBoard(COUPLED_PCB);

    const thread = buildKiCadTggCorrespondences({
      schematic: sch,
      board,
      modelicaPrefix: "BuckStage",
    });

    assert.strictEqual(thread.unlinkedSchematicRefs.length, 0);
    assert.strictEqual(thread.unlinkedBoardRefs.length, 0);
    assert(thread.projectionTable !== undefined, "Expected TggSymbolProjectionTable to be populated");
    assert(thread.projectionTable.getAllRules().length >= 4, "Expected TGG rules registered on projection table");

    const schToPcbComps = thread.links.filter((l) => l.kind === "sch_to_pcb_component");
    assert.strictEqual(schToPcbComps.length, 4);
    assert(schToPcbComps.some((l) => l.sourceId === "R1" && l.targetId === "R1"));

    const schToPcbNets = thread.links.filter((l) => l.kind === "sch_to_pcb_net");
    const linkedNetIds = new Set(schToPcbNets.map((l) => l.targetId));
    assert(linkedNetIds.has("VCC"));
    assert(linkedNetIds.has("SW"));
    assert(linkedNetIds.has("GND"));

    const modelicaLinks = thread.links.filter((l) => l.kind === "pcb_to_modelica");
    const r1Link = modelicaLinks.find((l) => l.sourceId === "R1");
    assert(r1Link !== undefined, "Expected pcb_to_modelica link for R1");
    assert.strictEqual(r1Link.targetId, "BuckStage.R1.R");
    assert.strictEqual(r1Link.attributes["siValue"], 10000);

    const c1Link = modelicaLinks.find((l) => l.sourceId === "C1");
    assert(c1Link !== undefined, "Expected pcb_to_modelica link for C1");
    assert.strictEqual(c1Link.targetId, "BuckStage.C1.C");
    assert(Math.abs(Number(c1Link.attributes["siValue"]) - 1e-7) < 1e-13);

    const l1Link = modelicaLinks.find((l) => l.sourceId === "L1");
    assert(l1Link !== undefined, "Expected pcb_to_modelica link for L1");
    assert.strictEqual(l1Link.targetId, "BuckStage.L1.L");
    assert(Math.abs(Number(l1Link.attributes["siValue"]) - 4.7e-6) < 1e-12);

    assert.deepStrictEqual(thread.modelicaBindings, ["BuckStage.R1.R", "BuckStage.C1.C", "BuckStage.L1.L"]);

    const mcadLinks = thread.links.filter((l) => l.kind === "pcb_to_mcad");
    assert(mcadLinks.some((l) => l.sourceId === "R1" && l.attributes["anchorKind"] === "footprint_courtyard"));
    assert(mcadLinks.some((l) => l.sourceId === "L1" && l.attributes["anchorKind"] === "footprint_courtyard"));
    assert(
      thread.mcadAnchors.some((a) => a.kind === "mounting_hole" && a.ref.startsWith("H1#")),
      "Expected mounting_hole MCAD anchor for np_thru_hole pad on H1",
    );
    assert(
      thread.mcadAnchors.some((a) => a.kind === "board_outline" && a.ref === "BOARD_OUTLINE"),
      "Expected board_outline MCAD anchor",
    );
  });

  it("computes and applies schematic-to-board ECO eliminating K2010/K2011/K2012/K2013/K2014 diagnostics", () => {
    const ecoSch = `(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:R"
          (symbol "R_1_1"
            (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
            (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
          )
        )
      )
      (symbol (lib_id "Device:R") (at 50 50 0)
        (property "Reference" "R1")
        (property "Value" "10k")
        (property "Footprint" "Resistor_SMD:R_0603")
      )
      (symbol (lib_id "Device:R") (at 70 50 0)
        (property "Reference" "R2")
        (property "Value" "4.7k")
        (property "Footprint" "Resistor_SMD:R_0603")
      )
      (label "VCC" (at 50 46.19 0))
      (label "GND" (at 50 53.81 0))
      (label "VCC" (at 70 46.19 0))
      (label "GND" (at 70 53.81 0))
    )`;

    const driftedPcb = `(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "VCC")
      (net 2 "GND")
      (footprint "Resistor_SMD:R_0805"
        (layer "F.Cu")
        (at 20 20)
        (property "Reference" "R1")
        (property "Value" "22k")
        (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
        (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
      )
      (footprint "Capacitor_SMD:C_0603"
        (layer "F.Cu")
        (at 40 20)
        (property "Reference" "C99")
        (property "Value" "100nF")
      )
      (gr_rect (start 0 0) (end 80 50) (layer "Edge.Cuts") (width 0.1))
    )`;

    const sch = parseKiCadSchematic(ecoSch);
    const board = parseKiCadBoard(driftedPcb);

    const beforeDiags = verifySchematicPcbConsistency(sch, board);
    const beforeCodes = new Set(beforeDiags.map((d) => d.code));
    assert(beforeCodes.has("K2010"));
    assert(beforeCodes.has("K2011"));
    assert(beforeCodes.has("K2012"));
    assert(beforeCodes.has("K2013"));
    assert(beforeCodes.has("K2014"));

    const eco = computeKiCadSchematicToBoardEco(sch, board);
    assert.strictEqual(eco.addFootprints.length, 1);
    assert.strictEqual(eco.addFootprints[0]?.refDes, "R2");
    assert.deepStrictEqual(eco.removeFootprints, ["C99"]);
    assert.deepStrictEqual(eco.updateValues, [{ refDes: "R1", from: "22k", to: "10k" }]);
    assert.deepStrictEqual(eco.updateFootprints, [
      { refDes: "R1", from: "Resistor_SMD:R_0805", to: "Resistor_SMD:R_0603" },
    ]);
    assert(eco.netChanges.some((nc) => nc.refDes === "R1" && nc.pad === "1" && nc.toNet === "VCC"));

    const updatedBoard = applyKiCadEcoToBoard(board, eco);
    // Input board remains unmodified
    assert(board.footprints.some((fp) => fp.refDes === "C99"));
    assert(!board.footprints.some((fp) => fp.refDes === "R2"));

    const afterDiags = verifySchematicPcbConsistency(sch, updatedBoard);
    assert.deepStrictEqual(
      afterDiags,
      [],
      `Expected 0 consistency diagnostics after ECO, got: ${JSON.stringify(afterDiags)}`,
    );

    // Verify the ECO-updated board serializes and re-parses cleanly
    const serialized = exportToKiCadPcb(kicadBoardToPcbLayout(updatedBoard));
    const reparsed = parseKiCadBoard(serialized);
    assert.strictEqual(reparsed.footprints.length, 2);
    const reparsedDiags = verifySchematicPcbConsistency(sch, reparsed);
    assert.deepStrictEqual(reparsedDiags, []);
  });

  it("computes blast radius across value edits, placement moves, and copper trace changes", () => {
    const sch = parseKiCadSchematic(COUPLED_SCH);
    const before = parseKiCadBoard(COUPLED_PCB);
    const thread = buildKiCadTggCorrespondences({
      schematic: sch,
      board: before,
      modelicaPrefix: "BuckStage",
    });

    // 1. Modify R1 value (10k -> 22k) -> impacts Modelica binding BuckStage.R1.R
    const afterValueEdit = parseKiCadBoard(COUPLED_PCB);
    const r1Val = afterValueEdit.footprints.find((f) => f.refDes === "R1")!;
    r1Val.value = "22k";

    const valueReport = computeKiCadBlastRadius(before, afterValueEdit, thread, [
      { path: "buck.kicad_pcb", changeType: "modified" },
    ]);
    assert.deepStrictEqual(valueReport.changedRefs, ["R1"]);
    assert.deepStrictEqual(valueReport.impactedModelicaBindings, ["BuckStage.R1.R"]);
    assert.strictEqual(valueReport.impactedMcadAnchors.length, 0);
    assert(valueReport.impactedTggLinkIds.includes("pcb_to_modelica:R1"));
    assert(valueReport.impactedTggLinkIds.includes("sch_to_pcb_component:R1"));
    assert(valueReport.recommendedChecks.includes("consistency"));
    assert(valueReport.recommendedChecks.includes("si-pi"));
    assert.strictEqual(valueReport.affectedFiles[0]?.path, "buck.kicad_pcb");

    // 2. Move C1 placement -> impacts MCAD courtyard anchor C1 and mcad-clearance / drc
    const afterMove = parseKiCadBoard(COUPLED_PCB);
    const c1Move = afterMove.footprints.find((f) => f.refDes === "C1")!;
    c1Move.at = [36, 24];
    c1Move.courtyardBbox = [34.5, 23.2, 37.5, 24.8];

    const moveReport = computeKiCadBlastRadius(before, afterMove, thread);
    assert.deepStrictEqual(moveReport.changedRefs, ["C1"]);
    assert(moveReport.impactedMcadAnchors.includes("C1"));
    assert.strictEqual(moveReport.impactedModelicaBindings.length, 0);
    assert(moveReport.impactedTggLinkIds.includes("pcb_to_mcad:courtyard:C1"));
    assert(moveReport.recommendedChecks.includes("mcad-clearance"));
    assert(moveReport.recommendedChecks.includes("drc"));

    // 3. Modify copper trace on net SW -> impacts sch_to_pcb_net:SW + parasitics / si-pi / drc
    const afterTrace = parseKiCadBoard(COUPLED_PCB);
    const swSeg = afterTrace.segments.find((s) => s.netName === "SW")!;
    swSeg.end = [33, 22];
    swSeg.width = 0.25;

    const traceReport = computeKiCadBlastRadius(before, afterTrace, thread);
    assert.deepStrictEqual(traceReport.changedNets, ["SW"]);
    assert(traceReport.impactedTggLinkIds.includes("sch_to_pcb_net:SW"));
    assert(traceReport.recommendedChecks.includes("parasitics"));
    assert(traceReport.recommendedChecks.includes("si-pi"));
    assert(traceReport.recommendedChecks.includes("drc"));
  });
});

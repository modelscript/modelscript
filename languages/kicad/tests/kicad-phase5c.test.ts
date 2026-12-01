// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { parseKiCadLibTable } from "../src/lib-table.js";
import { lintKiCadHierarchy, lintKiCadSchematic } from "../src/lints/index.js";
import { computeDiffPairImpedance, computeTraceImpedance, extractBoardParasitics } from "../src/parasitics.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — Phase 5C (EM/SI Parasitics, Keepouts, Lib-Tables & Extended ERC)", () => {
  it("computes AC skin-effect resistance at 1 GHz > DC resistance for 1 oz copper", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (epsilon_r 4.3) (loss_tangent 0.02))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "SIG")
      (segment (start 0 0) (end 50 0) (width 0.2) (layer "F.Cu") (net 1))
    )`);

    const report = extractBoardParasitics(board);
    assert.strictEqual(report.traces.length, 1);
    const trace = report.traces[0]!;
    assert.strictEqual(typeof trace.acResistanceOhmAt1GHz, "number");
    assert(trace.acResistanceOhmAt1GHz! > trace.resistanceOhm);
  });

  it("computes asymmetric stripline Z0 and passes dielectricMm2 from stackup", () => {
    const symSmall = computeTraceImpedance(0.15, 0.15, 0.035, 4.3, false);
    const symExplicit = computeTraceImpedance(0.15, 0.15, 0.035, 4.3, false, 0.15);
    assert.strictEqual(symSmall.z0Ohm, symExplicit.z0Ohm);

    const asym = computeTraceImpedance(0.15, 0.15, 0.035, 4.3, false, 0.6);
    const symMid = computeTraceImpedance(0.15, 0.375, 0.035, 4.3, false);
    assert(asym.z0Ohm > symSmall.z0Ohm);
    assert(asym.z0Ohm < symMid.z0Ohm);

    // Symmetric order invariance: h1/h2 vs h2/h1
    const asymSwapped = computeTraceImpedance(0.15, 0.6, 0.035, 4.3, false, 0.15);
    assert(Math.abs(asym.z0Ohm - asymSwapped.z0Ohm) < 1e-9);

    const asymBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.15) (epsilon_r 4.3))
          (layer "In1.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 2" (type "core") (thickness 0.6) (epsilon_r 4.3))
          (layer "In2.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 3" (type "prepreg") (thickness 0.15) (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "CLK")
      (segment (start 0 0) (end 20 0) (width 0.15) (layer "In1.Cu") (net 1))
    )`);
    const report = extractBoardParasitics(asymBoard);
    assert.strictEqual(report.traces.length, 1);
    assert(Math.abs(report.traces[0]!.impedanceOhm - asym.z0Ohm) < 1e-6);
  });

  it("computes differential pair Z0, Zodd, Zeven, Zdiff, and couplingCoeff", () => {
    const diff = computeDiffPairImpedance(0.2, 0.15, 0.2, 0.035, 4.3, true);
    assert(diff.couplingCoeff > 0 && diff.couplingCoeff < 0.7);
    assert(diff.zOddOhm < diff.z0Ohm);
    assert(diff.zEvenOhm > diff.z0Ohm);
    assert(diff.zDiffOhm < 2 * diff.z0Ohm);
    assert(Math.abs(diff.zDiffOhm - 2 * diff.zOddOhm) < 1e-9);
  });

  it("extracts keepout rule zones into board.keepoutZones while excluding them from board.zones", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (polygon (pts (xy 0 0) (xy 50 0) (xy 50 50) (xy 0 50)))
      )
      (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu")
        (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
        (polygon (pts (xy 10 10) (xy 20 10) (xy 20 20) (xy 10 20)))
      )
    )`);

    assert.strictEqual(board.zones.length, 1);
    assert.strictEqual(board.zones[0]!.netName, "GND");

    assert(board.keepoutZones && board.keepoutZones.length === 1);
    const ko = board.keepoutZones[0]!;
    assert.strictEqual(ko.layer, "F.Cu");
    assert.deepStrictEqual(ko.layers, ["F.Cu", "B.Cu"]);
    assert.strictEqual(ko.vertices.length, 4);
    assert.strictEqual(ko.noTracks, true);
    assert.strictEqual(ko.noVias, true);
    assert.strictEqual(ko.noPads, false);
    assert.strictEqual(ko.noCopperPour, true);
    assert.strictEqual(ko.noFootprints, false);
  });

  it("parses sym_lib_table and fp_lib_table files", () => {
    const symTable = parseKiCadLibTable(`(sym_lib_table
      (version 7)
      (lib (name "Device")(type "KiCad")(uri "\${KICAD7_SYMBOL_DIR}/Device.kicad_sym")(options "")(descr "Generic symbols"))
      (lib (name "Custom")(type "KiCad")(uri "./libs/custom.kicad_sym")(options "ro")(descr "Project symbols"))
    )`);

    assert.strictEqual(symTable.kind, "sym_lib_table");
    assert.strictEqual(symTable.version, 7);
    assert.strictEqual(symTable.diagnostics.length, 0);
    assert.strictEqual(symTable.entries.length, 2);
    assert.deepStrictEqual(symTable.entries[0], {
      name: "Device",
      type: "KiCad",
      uri: "${KICAD7_SYMBOL_DIR}/Device.kicad_sym",
      options: "",
      descr: "Generic symbols",
    });
    assert.strictEqual(symTable.entries[1]!.name, "Custom");
    assert.strictEqual(symTable.entries[1]!.options, "ro");

    const fpTable = parseKiCadLibTable(`(fp_lib_table
      (version 7)
      (lib (name "Resistor_SMD")(type "KiCad")(uri "\${KICAD7_FOOTPRINT_DIR}/Resistor_SMD.pretty")(options "")(descr "SMD resistors"))
    )`);

    assert.strictEqual(fpTable.kind, "fp_lib_table");
    assert.strictEqual(fpTable.version, 7);
    assert.strictEqual(fpTable.diagnostics.length, 0);
    assert.strictEqual(fpTable.entries.length, 1);
    assert.deepStrictEqual(fpTable.entries[0], {
      name: "Resistor_SMD",
      type: "KiCad",
      uri: "${KICAD7_FOOTPRINT_DIR}/Resistor_SMD.pretty",
      options: "",
      descr: "SMD resistors",
    });
  });

  it("emits K3007 for off-grid pins and wires only when checkGrid is enabled", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:R"
          (symbol "R_1_1"
            (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
            (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
          )
        )
      )
      (symbol (lib_id "Device:R") (at 25.5 25.4 0) (property "Reference" "R1") (property "Value" "10k"))
      (wire (pts (xy 25.4 21.59) (xy 30.55 21.59)))
    )`);

    const defaultDiags = lintKiCadSchematic(sch);
    assert.strictEqual(defaultDiags.filter((d) => d.code === "K3007").length, 0);

    const gridDiags = lintKiCadSchematic(sch, { checkGrid: true });
    const k3007 = gridDiags.filter((d) => d.code === "K3007");
    // R1.1 (25.5, 21.59), R1.2 (25.5, 29.21), and wire end (30.55, 21.59) are off the 1.27 mm grid
    assert.strictEqual(k3007.length, 3);
    assert(k3007.every((d) => d.severity === "warning"));
  });

  it("emits K3008 in lintKiCadHierarchy when parent sheet pins and child hierarchical_labels mismatch", () => {
    const rootMatched = `(kicad_sch
      (version 20231120)
      (sheet (at 40 10) (size 20 20)
        (property "Sheetname" "FilterStage")
        (property "Sheetfile" "filter.kicad_sch")
        (pin "IN" input (at 40 15 180))
      )
    )`;
    const childMatched = `(kicad_sch
      (version 20231120)
      (hierarchical_label "IN" (at 30 20 0))
    )`;

    const cleanDiags = lintKiCadHierarchy(rootMatched, parseKiCadSchematic(rootMatched), {
      "filter.kicad_sch": parseKiCadSchematic(childMatched),
    });
    assert.strictEqual(cleanDiags.filter((d) => d.code === "K3008").length, 0);

    const rootMismatched = `(kicad_sch
      (version 20231120)
      (sheet (at 40 10) (size 20 20)
        (property "Sheetname" "FilterStage")
        (property "Sheetfile" "filter.kicad_sch")
        (pin "IN" input (at 40 15 180))
        (pin "EXTRA_PIN" output (at 60 15 0))
      )
    )`;
    const childMismatched = `(kicad_sch
      (version 20231120)
      (hierarchical_label "IN" (at 30 20 0))
      (hierarchical_label "ORPHAN_LABEL" (at 30 25 0))
    )`;

    const mismatchDiags = lintKiCadHierarchy(rootMismatched, parseKiCadSchematic(rootMismatched), {
      "filter.kicad_sch": parseKiCadSchematic(childMismatched),
    });
    const k3008 = mismatchDiags.filter((d) => d.code === "K3008");
    assert.strictEqual(k3008.length, 2);
    assert(k3008.every((d) => d.severity === "error"));
    assert(k3008.some((d) => d.message.includes("EXTRA_PIN")));
    assert(k3008.some((d) => d.message.includes("ORPHAN_LABEL")));
  });
});

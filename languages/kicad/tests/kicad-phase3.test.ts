// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { exportToKiCadPcb } from "../src/export.js";
import { extractBoardParasitics } from "../src/parasitics.js";
import {
  parseKiCadBoard,
  parseKiCadDocument,
  parseKiCadFootprint,
  parseKiCadSchematic,
  parseKiCadSymbolLib,
} from "../src/parser/kicad-parser.js";
import { applyKiCadDruToDesignRules, parseKiCadDru } from "../src/project.js";
import { expandBusLabel } from "../src/schematic-netlist.js";

describe("@modelscript/kicad — Phase 3 Parity Features", () => {
  it("extracts standalone .kicad_sym libraries and .kicad_mod footprints via parseKiCadDocument", () => {
    const symLibSrc = `(kicad_symbol_lib
      (version 20231120)
      (generator "kicad_symbol_editor")
      (symbol "Custom:Base"
        (symbol "Base_1_1"
          (pin input line (at -5 0 0) (length 2.54) (name "IN") (number "1"))
          (pin output line (at 5 0 180) (length 2.54) (name "OUT") (number "2"))
        )
      )
      (symbol "Custom:Derived"
        (extends "Base")
      )
    )`;
    const symLib = parseKiCadSymbolLib(symLibSrc);
    assert.strictEqual(symLib.diagnostics.length, 0);
    assert.strictEqual(Object.keys(symLib.symbols).length, 2);
    assert.strictEqual(symLib.symbols["Custom:Derived"]?.pins.length, 2);

    const docSym = parseKiCadDocument(symLibSrc);
    assert.strictEqual(docSym.kind, "kicad_symbol_lib");

    const fpSrc = `(footprint "Package_SO:SOIC-8"
      (version 20240108)
      (generator "pcbnew")
      (layer "F.Cu")
      (property "Reference" "U1")
      (property "Value" "LM358")
      (pad "1" smd roundrect (at -2.7 -1.9) (size 1.5 0.6) (layers "F.Cu" "F.Mask"))
      (pad "2" smd roundrect (at -2.7 -0.6) (size 1.5 0.6) (layers "F.Cu" "F.Mask"))
    )`;
    const fpDoc = parseKiCadFootprint(fpSrc);
    assert.strictEqual(fpDoc.diagnostics.length, 0);
    assert.strictEqual(fpDoc.footprint.libId, "Package_SO:SOIC-8");
    assert.strictEqual(fpDoc.footprint.pads.length, 2);

    const docFp = parseKiCadDocument(fpSrc);
    assert.strictEqual(docFp.kind, "footprint");
  });

  it("tessellates (pts (arc ...)) inside zones/polygons and gr_bezier/fp_bezier curves", () => {
    const pcb = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (gr_line (start 0 0) (end 40 0) (layer "Edge.Cuts") (width 0.1))
      (gr_line (start 40 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
      (gr_bezier (pts (xy 40 30) (xy 25 38) (xy 15 38) (xy 0 30)) (stroke (width 0.1)) (layer "Edge.Cuts"))
      (gr_line (start 0 30) (end 0 0) (layer "Edge.Cuts") (width 0.1))
      (gr_bezier (pts (xy 5 5) (xy 10 15) (xy 20 15) (xy 25 5)) (stroke (width 0.2)) (layer "F.SilkS"))
      (footprint "Logo:Curve" (layer "F.Cu") (at 10 10)
        (fp_bezier (pts (xy 0 0) (xy 2 4) (xy 4 4) (xy 6 0)) (stroke (width 0.15)) (layer "F.SilkS"))
      )
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (polygon (pts (xy 2 2) (xy 20 2) (arc (start 20 2) (mid 25 10) (end 20 18)) (xy 2 18)))
      )
    )`);

    assert.strictEqual(pcb.diagnostics.length, 0);
    assert(pcb.outline.length > 10, `Expected Bezier Edge.Cuts outline points, got ${pcb.outline.length}`);
    assert((pcb.graphicLines?.length ?? 0) >= 24, "Expected tessellated gr_bezier + fp_bezier silkscreen lines");
    assert(pcb.zones[0]!.vertices.length > 6, "Expected tessellated arc points inside zone polygon");
  });

  it("parses schematic buses, bus_entry, bus_alias and expands bus labels", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (bus (pts (xy 10 10) (xy 50 10) (xy 50 30)))
      (bus_entry (at 10 10) (size 2.54 2.54))
      (bus_alias "SPI" (members "MOSI" "MISO" "SCK" "CS[0..1]"))
      (label "DATA[0..3]" (at 20 10 0))
    )`);

    assert.strictEqual(sch.diagnostics.length, 0);
    assert.strictEqual(sch.buses?.length, 2);
    assert.strictEqual(sch.busEntries?.length, 1);
    assert.strictEqual(sch.busAliases?.length, 1);
    assert.deepStrictEqual(expandBusLabel("DATA[0..3]"), ["DATA0", "DATA1", "DATA2", "DATA3"]);
    assert.deepStrictEqual(expandBusLabel("ADDR[3..1]"), ["ADDR3", "ADDR2", "ADDR1"]);
    assert.deepStrictEqual(expandBusLabel("{SPI}", sch.busAliases), ["MOSI", "MISO", "SCK", "CS0", "CS1"]);
  });

  it("extracts via RLGC parasitics and lossTangent dielectric attenuation", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup (stackup
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In1.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 2" (type "core") (thickness 1.0) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))
        (layer "B.Cu" (type "copper") (thickness 0.035))
      ))
      (net 0 "")
      (net 1 "RF")
      (segment (start 0 0) (end 20 0) (width 0.35) (layer "F.Cu") (net 1))
      (via (at 20 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
    )`);

    const withoutVia = extractBoardParasitics({ ...board, vias: [] });
    const withVia = extractBoardParasitics(board);

    assert.strictEqual(withVia.traces[0]?.lossTangent, 0.02);
    assert((withVia.traces[0]?.attenuationDbPerMmAt1GHz ?? 0) > 0);
    assert.strictEqual(withVia.vias?.length, 1);
    assert((withVia.vias?.[0]?.inductanceNH ?? 0) > 0.5);
    assert((withVia.vias?.[0]?.capacitancePF ?? 0) > 0.1);
    assert(withVia.nets["RF"]!.totalInductanceNH > withoutVia.nets["RF"]!.totalInductanceNH);
    assert(withVia.nets["RF"]!.totalCapacitancePF > withoutVia.nets["RF"]!.totalCapacitancePF);
  });

  it("parses .kicad_dru custom DRC rules and round-trips np_thru_hole and blind via spans", () => {
    const dru = parseKiCadDru(`(version 1)
      (rule "Min Track" (constraint track_width (min 8mil)) (severity error))
      (rule "Min Clearance" (constraint clearance (min 0.2mm)) (severity error))
      (rule "Edge" (constraint edge_clearance (min 0.4mm)) (severity warning))
    `);
    assert.strictEqual(dru.diagnostics.length, 0);
    assert.strictEqual(dru.rules.length, 3);

    const rules = applyKiCadDruToDesignRules(dru);
    assert(Math.abs(rules.minTraceWidth - 8 * 0.0254) < 1e-6);
    assert.strictEqual(rules.minClearance, 0.2);
    assert.strictEqual(rules.boardEdgeClearance, 0.4);

    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (layers
        (0 "F.Cu" signal)
        (1 "In1.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG")
      (footprint "MountingHole:MH_3.2mm" (layer "F.Cu") (at 10 10)
        (property "Reference" "H1") (property "Value" "3.2mm")
        (pad "1" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (net 0 ""))
      )
      (via (at 20 20) (size 0.5) (drill 0.2) (layers "F.Cu" "In1.Cu") (net 1))
    )`);

    const exported = exportToKiCadPcb(kicadBoardToPcbLayout(board));
    assert(exported.includes('(pad "1" np_thru_hole circle'));
    assert(exported.includes('(layers "F.Cu" "In1.Cu")'));
    const reparsed = parseKiCadBoard(exported);
    assert.strictEqual(reparsed.footprints[0]?.pads[0]?.padType, "np_thru_hole");
    assert.deepStrictEqual(reparsed.vias[0]?.layers, ["F.Cu", "In1.Cu"]);
  });
});

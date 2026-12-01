// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { exportToKiCadSchematic } from "../src/export.js";
import { extractSheetRefs } from "../src/hierarchy.js";
import { extractKiCadBom, extractKiCadPos, formatKiCadBomCsv, formatKiCadPosCsv } from "../src/manufacturing.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

const RICH_SCHEMATIC_SRC = `(kicad_sch
  (version 20231120)
  (generator "eeschema")
  (lib_symbols
    (symbol "Device:R"
      (symbol "R_0_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "power:VCC"
      (power)
      (symbol "VCC_0_1"
        (pin power_in line (at 0 0 90) (length 0) (name "VCC") (number "1"))
      )
    )
  )
  (wire (pts (xy 100 96.19) (xy 100 90)))
  (wire (pts (xy 100 103.81) (xy 110 103.81)))
  (bus (pts (xy 120 80) (xy 140 80)))
  (bus_entry (at 120 80) (size 2.54 2.54))
  (bus_alias "DATA" (members "D0" "D1"))
  (junction (at 100 90))
  (no_connect (at 110 103.81))
  (label "NET_A" (at 100 90 0))
  (global_label "VCC_IO" (at 100 85 0))
  (hierarchical_label "OUT_SIG" (at 110 103.81 0))
  (symbol (lib_id "Device:R") (at 100 100 90) (mirror x) (unit 1) (in_bom yes) (on_board yes)
    (property "Reference" "R1" (at 100 100 0))
    (property "Value" "10k" (at 100 100 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 100 100 0))
    (instances (project "demo" (path "/root" (reference "R1") (unit 1))))
  )
  (symbol (lib_id "Device:R") (at 110 100 0) (unit 1) (dnp yes) (in_bom no)
    (property "Reference" "R2" (at 110 100 0))
    (property "Value" "10k" (at 110 100 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 110 100 0))
  )
  (symbol (lib_id "power:VCC") (at 100 90 0) (in_bom no)
    (property "Reference" "#PWR01" (at 100 90 0))
    (property "Value" "VCC" (at 100 90 0))
  )
  (erc_exclusions "K3003" "K3002")
)`;

const BOM_POS_PCB_SRC = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (net 0 "")
  (net 1 "VCC")
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 20 90)
    (property "Reference" "R10")
    (property "Value" "10k")
    (property "MPN" "RC0603FR-0710KL")
  )
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 15 20 0)
    (property "Reference" "R2")
    (property "Value" "10k")
  )
  (footprint "Resistor_SMD:R_0603" (layer "B.Cu") (at 20 25 180)
    (property "Reference" "R1")
    (property "Value" "10k")
  )
  (footprint "Capacitor_SMD:C_0402" (layer "B.Cu") (at 30 40 270)
    (attr smd dnp)
    (property "Reference" "C1")
    (property "Value" "100nF")
  )
  (footprint "MountingHole:MountingHole_3.2mm" (layer "F.Cu") (at 5 5 0)
    (property "Reference" "")
    (property "Value" "MH")
  )
)`;

describe("@modelscript/kicad — Phase 7A (Schematic Export, BOM & Pick-and-Place)", () => {
  it("round-trips a KiCad schematic through exportToKiCadSchematic and parseKiCadSchematic", () => {
    const sch = parseKiCadSchematic(RICH_SCHEMATIC_SRC);
    assert.strictEqual(sch.diagnostics.length, 0);

    const exported = exportToKiCadSchematic(sch);
    const rt = parseKiCadSchematic(exported);

    assert.strictEqual(rt.diagnostics.length, 0);
    assert.strictEqual(rt.version, sch.version);
    assert.strictEqual(rt.generator, sch.generator);
    assert.strictEqual(rt.symbols.length, sch.symbols.length);
    assert.strictEqual(rt.wires.length, sch.wires.length);
    assert.strictEqual(rt.buses?.length, sch.buses?.length);
    assert.strictEqual(rt.busEntries?.length, sch.busEntries?.length);
    assert.strictEqual(rt.busAliases?.length, sch.busAliases?.length);
    assert.strictEqual(rt.junctions.length, sch.junctions.length);
    assert.strictEqual(rt.noConnects.length, sch.noConnects.length);
    assert.strictEqual(rt.labels.length, sch.labels.length);
    assert.deepStrictEqual(rt.ercExclusions, sch.ercExclusions);

    const r1 = rt.symbols.find((s) => s.refDes === "R1");
    assert(r1, "R1 should round-trip");
    assert.strictEqual(r1.libId, "Device:R");
    assert.deepStrictEqual(r1.at, [100, 100]);
    assert.strictEqual(r1.rotation, 90);
    assert.strictEqual(r1.mirror, "x");
    assert.strictEqual(r1.unit, 1);
    assert.strictEqual(r1.footprint, "Resistor_SMD:R_0603");
    assert.strictEqual(r1.instances?.[0]?.reference, "R1");

    const r2 = rt.symbols.find((s) => s.refDes === "R2");
    assert(r2, "R2 should round-trip");
    assert.strictEqual(r2.dnp, true);
    assert.strictEqual(r2.inBom, false);

    assert.deepStrictEqual(
      rt.labels.map((l) => [l.kind, l.name, l.at]),
      sch.labels.map((l) => [l.kind, l.name, l.at]),
    );

    // Also verify sheet serialization when sheets are attached
    const schWithSheets = {
      ...sch,
      sheets: [
        {
          sheetName: "Power",
          sheetFile: "power.kicad_sch",
          at: [50, 50] as [number, number],
          size: [30, 20] as [number, number],
          pins: [{ name: "VIN", direction: "input", at: [50, 55] as [number, number] }],
          instances: [{ project: "demo", path: "/root/power", page: "2" }],
        },
      ],
    };
    const exportedWithSheet = exportToKiCadSchematic(schWithSheets);
    assert.strictEqual(parseKiCadSchematic(exportedWithSheet).diagnostics.length, 0);
    const sheetRefs = extractSheetRefs(exportedWithSheet);
    assert.strictEqual(sheetRefs.length, 1);
    assert.strictEqual(sheetRefs[0]!.sheetName, "Power");
    assert.strictEqual(sheetRefs[0]!.sheetFile, "power.kicad_sch");
    assert.strictEqual(sheetRefs[0]!.pins[0]!.name, "VIN");
  });

  it("extracts grouped and naturally sorted BOMs from PCB and schematic and formats CSV", () => {
    const board = parseKiCadBoard(BOM_POS_PCB_SRC);
    const bomAll = extractKiCadBom(board);
    assert.strictEqual(bomAll.length, 2);

    const cap = bomAll[0]!;
    assert.deepStrictEqual(cap.refs, ["C1"]);
    assert.strictEqual(cap.dnp, true);

    const resistors = bomAll[1]!;
    assert.deepStrictEqual(resistors.refs, ["R1", "R2", "R10"]);
    assert.strictEqual(resistors.quantity, 3);
    assert.strictEqual(resistors.value, "10k");
    assert.strictEqual(resistors.footprint, "Resistor_SMD:R_0603");
    assert.strictEqual(resistors.dnp, false);
    assert.strictEqual(resistors.properties["MPN"], "RC0603FR-0710KL");

    const bomNoDnp = extractKiCadBom(board, { excludeDnp: true });
    assert.strictEqual(bomNoDnp.length, 1);
    assert.deepStrictEqual(bomNoDnp[0]!.refs, ["R1", "R2", "R10"]);

    const bomUngrouped = extractKiCadBom(board, { groupByValueFootprint: false });
    assert.strictEqual(bomUngrouped.length, 4);
    assert.deepStrictEqual(
      bomUngrouped.map((r) => r.refs[0]),
      ["C1", "R1", "R2", "R10"],
    );

    const csv = formatKiCadBomCsv(bomAll);
    const csvLines = csv.split("\n");
    assert.strictEqual(csvLines[0], "Reference,Qty,Value,Footprint,DNP");
    assert.strictEqual(csvLines[1], '"C1",1,"100nF","Capacitor_SMD:C_0402","DNP"');
    assert.strictEqual(csvLines[2], '"R1,R2,R10",3,"10k","Resistor_SMD:R_0603",""');

    // Schematic BOM: skips #PWR01, detects DNP/inBom=false, respects excludeDnp
    const sch = parseKiCadSchematic(RICH_SCHEMATIC_SRC);
    const schBom = extractKiCadBom(sch);
    assert.strictEqual(schBom.length, 2);
    assert.deepStrictEqual(schBom[0]!.refs, ["R1"]);
    assert.strictEqual(schBom[0]!.dnp, false);
    assert.deepStrictEqual(schBom[1]!.refs, ["R2"]);
    assert.strictEqual(schBom[1]!.dnp, true);
    assert.strictEqual(extractKiCadBom(sch, { excludeDnp: true }).length, 1);
  });

  it("extracts Pick-and-Place centroid rows with top/bottom side and CSV formatting", () => {
    const board = parseKiCadBoard(BOM_POS_PCB_SRC);
    const pos = extractKiCadPos(board);

    assert.deepStrictEqual(
      pos.map((r) => [r.ref, r.side, r.posXMm, r.posYMm, r.rotDeg]),
      [
        ["C1", "bottom", 30, 40, 270],
        ["R1", "bottom", 20, 25, 180],
        ["R2", "top", 15, 20, 0],
        ["R10", "top", 10, 20, 90],
      ],
    );

    const csv = formatKiCadPosCsv(pos);
    const lines = csv.split("\n");
    assert.strictEqual(lines[0], "Ref,Val,Package,PosX,PosY,Rot,Side");
    assert.strictEqual(lines[1], '"C1","100nF","Capacitor_SMD:C_0402",30.0000,40.0000,270.0000,"bottom"');
    assert.strictEqual(lines[4], '"R10","10k","Resistor_SMD:R_0603",10.0000,20.0000,90.0000,"top"');
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { deterministicUuid } from "../src/export.js";
import {
  DEFAULT_SCHEMATIC_GRID_MM,
  SchematicEditorController,
  type SchematicEditorStateSnapshot,
} from "../src/layout/schematic-editor-controller.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — SchematicEditorController", () => {
  it("snaps symbol placement, wire endpoints, labels, power symbols, and no-connects to 1.27 mm grid", () => {
    const ctrl = new SchematicEditorController();
    assert.strictEqual(ctrl.getGridMm(), DEFAULT_SCHEMATIC_GRID_MM);
    assert.strictEqual(ctrl.getGridMm(), 1.27);

    const snapped = ctrl.snapPoint({ x: 10.0, y: 20.1 });
    // 8 * 1.27 = 10.16, 16 * 1.27 = 20.32
    assert.strictEqual(snapped.x, 10.16);
    assert.strictEqual(snapped.y, 20.32);

    const r1 = ctrl.placeSymbol({
      libId: "Device:R",
      refdes: "R1",
      value: "10k",
      footprint: "Resistor_SMD:R_0603_1608Metric",
      x: 10.0,
      y: 20.1,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });

    assert.deepStrictEqual(r1.at, [10.16, 20.32]);
    assert.deepStrictEqual(r1.pins[0]?.sheetPos, [10.16, 16.51]);
    assert.deepStrictEqual(r1.pins[1]?.sheetPos, [10.16, 24.13]);

    const segs = ctrl.addWire({ x: 10.2, y: 16.4 }, { x: 25.3, y: 16.6 });
    assert.strictEqual(segs.length, 1);
    assert.deepStrictEqual(segs[0]?.start, [10.16, 16.51]);
    assert.deepStrictEqual(segs[0]?.end, [25.4, 16.51]);

    const lbl = ctrl.addLabel("VIN", 25.3, 16.6);
    assert.deepStrictEqual(lbl.at, [25.4, 16.51]);

    const pwr = ctrl.addPowerSymbol("GND", 10.2, 24.2);
    assert.deepStrictEqual(pwr.at, [10.16, 24.13]);

    const nc = ctrl.addNoConnect(30.4, 30.6);
    assert.deepStrictEqual(nc.at, [30.48, 30.48]);
  });

  it("routes orthogonal L-wires, merges collinear overlaps, auto-inserts T-junctions, and round-trips through .kicad_sch", () => {
    const ctrl = new SchematicEditorController();

    // Horizontal bus wire: (10.16, 20.32) -> (30.48, 20.32)
    ctrl.addWire({ x: 10.16, y: 20.32 }, { x: 20.32, y: 20.32 });
    // Collinear overlapping extension: (15.24, 20.32) -> (30.48, 20.32)
    ctrl.addWire({ x: 15.24, y: 20.32 }, { x: 30.48, y: 20.32 });

    let sch = ctrl.getSchematic();
    assert.strictEqual(sch.wires.length, 1, "Collinear overlapping wires should merge into one segment");
    assert.deepStrictEqual(sch.wires[0]?.start, [10.16, 20.32]);
    assert.deepStrictEqual(sch.wires[0]?.end, [30.48, 20.32]);
    assert.strictEqual(sch.junctions.length, 0);

    // Orthogonal L-wire ("hv") tapping mid-segment into (20.32, 20.32)
    const lSegs = ctrl.addWire({ x: 20.32, y: 20.32 }, { x: 25.4, y: 30.48 }, "hv");
    assert.strictEqual(lSegs.length, 2);
    assert.deepStrictEqual(lSegs[0], { start: [20.32, 20.32], end: [25.4, 20.32] });
    assert.deepStrictEqual(lSegs[1], { start: [25.4, 20.32], end: [25.4, 30.48] });

    // Wait: first segment (20.32, 20.32)->(25.4, 20.32) is collinear with (10.16, 20.32)->(30.48, 20.32),
    // so it merges into it, leaving the vertical leg (25.4, 20.32)->(25.4, 30.48) tapping at (25.4, 20.32)!
    sch = ctrl.getSchematic();
    assert.strictEqual(sch.wires.length, 2);
    assert.strictEqual(sch.junctions.length, 1, "Expected auto T-junction at tap point");
    assert.deepStrictEqual(sch.junctions[0]?.at, [25.4, 20.32]);

    // Add a direct vertical tap into (15.24, 20.32)
    ctrl.addWire({ x: 15.24, y: 10.16 }, { x: 15.24, y: 20.32 }, "vh");
    sch = ctrl.getSchematic();
    assert.strictEqual(sch.junctions.length, 2);
    assert(sch.junctions.some((j) => j.at[0] === 15.24 && j.at[1] === 20.32));

    // Add a non-terminating crossing wire over (10.16, 20.32)-(30.48, 20.32): should NOT add a junction
    ctrl.addWire({ x: 17.78, y: 15.24 }, { x: 17.78, y: 25.4 });
    sch = ctrl.getSchematic();
    assert.strictEqual(sch.junctions.length, 2, "Non-terminating crossing wires must not auto-insert a junction");

    // Export to .kicad_sch and re-parse cleanly
    const exported = ctrl.exportToKiCadSchematic();
    const reparsed = parseKiCadSchematic(exported);
    assert.strictEqual(reparsed.diagnostics.length, 0);
    assert.strictEqual(reparsed.wires.length, sch.wires.length);
    assert.strictEqual(reparsed.junctions.length, sch.junctions.length);
  });

  it("extracts live netlist and clears ERC diagnostics as pins are wired and conflicts resolved", () => {
    const ctrl = new SchematicEditorController();

    ctrl.placeSymbol({
      libId: "Device:R",
      refdes: "R1",
      value: "1k",
      x: 25.4,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });

    // Duplicate refdes R1 -> should trigger K2002 + unconnected pin K3002
    ctrl.placeSymbol({
      libId: "Device:R",
      refdes: "R1",
      value: "1k",
      x: 38.1,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });

    let erc = ctrl.runLiveErc();
    let codes = new Set(erc.map((d) => d.code));
    assert(codes.has("K2002"), "Expected K2002 duplicate refdes diagnostic");
    assert(codes.has("K3002"), "Expected K3002 unconnected pin diagnostic");

    // Delete duplicate R1 and build a complete RC filter with V1, R1, C1
    ctrl.deleteSymbol("R1");
    ctrl.deleteSymbol("R1");
    ctrl.placeSymbol({
      libId: "Simulation_SPICE:VDC",
      refdes: "V1",
      value: "5V",
      x: 12.7,
      y: 25.4,
      pins: [
        { number: "1", name: "+", x: 0, y: -3.81 },
        { number: "2", name: "-", x: 0, y: 3.81 },
      ],
    });
    ctrl.placeSymbol({
      libId: "Device:R",
      refdes: "R1",
      value: "1k",
      x: 25.4,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });
    ctrl.placeSymbol({
      libId: "Device:C",
      refdes: "C1",
      value: "100nF",
      x: 38.1,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });

    erc = ctrl.runLiveErc();
    assert(
      erc.some((d) => d.code === "K3002"),
      "Unwired pins should trigger K3002",
    );

    // Connect V1.1 and R1.1 via VIN labels, wire R1.2 to C1.1 cleanly through channel (31.75), and ground V1.2 & C1.2
    ctrl.addLabel("VIN", 12.7, 21.59, "global");
    ctrl.addLabel("VIN", 25.4, 21.59, "global");
    ctrl.addWire({ x: 25.4, y: 29.21 }, { x: 31.75, y: 21.59 }, "hv");
    ctrl.addWire({ x: 31.75, y: 21.59 }, { x: 38.1, y: 21.59 });
    ctrl.addPowerSymbol("GND", 12.7, 29.21);
    ctrl.addPowerSymbol("GND", 38.1, 29.21);

    const netlist = ctrl.getNetlist();
    assert.strictEqual(netlist.netlist.components.length, 3);
    assert.strictEqual(netlist.pinNetMap.get("V1.1"), "VIN");
    assert.strictEqual(netlist.pinNetMap.get("R1.1"), "VIN");
    assert.strictEqual(netlist.pinNetMap.get("V1.2"), "GND");
    assert.strictEqual(netlist.pinNetMap.get("C1.2"), "GND");
    assert.strictEqual(netlist.pinNetMap.get("R1.2"), netlist.pinNetMap.get("C1.1"));
    assert.notStrictEqual(netlist.pinNetMap.get("R1.2"), "VIN");
    assert.notStrictEqual(netlist.pinNetMap.get("R1.2"), "GND");

    erc = ctrl.runLiveErc();
    assert.strictEqual(erc.length, 0, `Expected zero ERC errors after wiring, got: ${JSON.stringify(erc)}`);

    const state = ctrl.getState();
    assert.strictEqual(state.erc.length, 0);
    assert.strictEqual(state.netlist.pinNetMap.get("R1.1"), "VIN");
    assert.strictEqual(state.canUndo, true);
    assert.strictEqual(state.canRedo, false);
  });

  it("supports rubber-band move/rotate, wire deletion by UUID, subscriber notifications, and exact undo/redo", () => {
    const notifications: SchematicEditorStateSnapshot[] = [];
    const ctrl = new SchematicEditorController();
    const unsub = ctrl.subscribe((s) => notifications.push(s));

    ctrl.placeSymbol({
      libId: "Device:R",
      refdes: "R1",
      value: "4.7k",
      x: 25.4,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });
    // Wire terminating on R1.1 (25.4, 21.59)
    ctrl.addWire({ x: 10.16, y: 21.59 }, { x: 25.4, y: 21.59 });
    // T-tap into middle of wire
    ctrl.addWire({ x: 17.78, y: 21.59 }, { x: 17.78, y: 30.48 });

    const beforeMove = JSON.stringify(ctrl.getSchematic());
    assert.strictEqual(ctrl.getSchematic().junctions.length, 1);

    // Move R1 to (30.48, 25.4) -> rubber-band stretches attached wire endpoint from (25.4, 21.59) to (30.48, 21.59)
    const moved = ctrl.moveSymbol("R1", 30.48, 25.4);
    assert.deepStrictEqual(moved.at, [30.48, 25.4]);
    assert.deepStrictEqual(moved.pins[0]?.sheetPos, [30.48, 21.59]);
    assert(
      ctrl.getSchematic().wires.some((w) => w.end[0] === 30.48 && w.end[1] === 21.59),
      "Expected rubber-band wire endpoint to follow moved pin",
    );

    // Undo move -> exact restoration
    assert.strictEqual(ctrl.undo(), true);
    assert.strictEqual(JSON.stringify(ctrl.getSchematic()), beforeMove);
    assert.strictEqual(ctrl.canRedo(), true);

    // Redo move
    assert.strictEqual(ctrl.redo(), true);
    assert.deepStrictEqual(ctrl.getSchematic().symbols[0]?.at, [30.48, 25.4]);

    // Rotate R1 by 90 degrees -> pin 1 rotates to left (-3.81, 0) from center (30.48, 25.4) = (26.67, 25.4)
    const rotated = ctrl.rotateSymbol("R1", 90);
    assert.strictEqual(rotated.rotation, 90);
    assert.deepStrictEqual(rotated.pins[0]?.sheetPos, [26.67, 25.4]);
    assert.deepStrictEqual(rotated.pins[1]?.sheetPos, [34.29, 25.4]);

    // Delete wire by deterministic UUID
    const sch = ctrl.getSchematic();
    const w0 = sch.wires[0]!;
    const w0Uuid = deterministicUuid(`wire:0:${w0.start[0]},${w0.start[1]}->${w0.end[0]},${w0.end[1]}`);
    ctrl.deleteWire(w0Uuid);
    assert.strictEqual(ctrl.getSchematic().wires.length, sch.wires.length - 1);

    // Undo all the way back to empty schematic
    while (ctrl.canUndo()) {
      ctrl.undo();
    }
    assert.strictEqual(ctrl.getSchematic().symbols.length, 0);
    assert.strictEqual(ctrl.getSchematic().wires.length, 0);
    assert.strictEqual(ctrl.getSchematic().junctions.length, 0);
    assert.strictEqual(ctrl.undo(), false);
    assert(notifications.length > 0);
    unsub();
  });

  it("syncs schematic netlist and components to KiCadBoard via ECO", () => {
    const ctrl = new SchematicEditorController();
    ctrl.placeSymbol({
      libId: "Device:R",
      refdes: "R1",
      value: "10k",
      footprint: "Resistor_SMD:R_0603_1608Metric",
      x: 25.4,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });
    ctrl.placeSymbol({
      libId: "Device:C",
      refdes: "C1",
      value: "100nF",
      footprint: "Capacitor_SMD:C_0603_1608Metric",
      x: 38.1,
      y: 25.4,
      pins: [
        { number: "1", name: "~", x: 0, y: -3.81 },
        { number: "2", name: "~", x: 0, y: 3.81 },
      ],
    });
    ctrl.addLabel("VIN", 25.4, 21.59);
    ctrl.addWire({ x: 25.4, y: 29.21 }, { x: 31.75, y: 21.59 }, "hv");
    ctrl.addWire({ x: 31.75, y: 21.59 }, { x: 38.1, y: 21.59 });
    ctrl.addLabel("VOUT", 38.1, 21.59);
    ctrl.addPowerSymbol("GND", 38.1, 29.21);

    const initialBoardSource = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (net 0 "")
      (footprint "Resistor_SMD:R_0402_1005Metric"
        (layer "F.Cu")
        (at 10 10)
        (property "Reference" "R1")
        (property "Value" "1k")
        (pad "1" smd rect (at -0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 0 ""))
        (pad "2" smd rect (at 0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 0 ""))
      )
      (footprint "Device:Orphan"
        (layer "F.Cu")
        (at 30 10)
        (property "Reference" "U99")
        (property "Value" "X")
      )
    )`;

    const syncResult = ctrl.syncToBoard(initialBoardSource);
    assert.strictEqual(syncResult.eco.addFootprints.length, 1);
    assert.strictEqual(syncResult.eco.addFootprints[0]?.refDes, "C1");
    assert.deepStrictEqual(syncResult.eco.removeFootprints, ["U99"]);
    assert.strictEqual(syncResult.eco.updateValues[0]?.to, "10k");
    assert.strictEqual(syncResult.eco.updateFootprints[0]?.to, "Resistor_SMD:R_0603_1608Metric");
    assert.strictEqual(
      syncResult.diagnostics.length,
      0,
      `Expected 0 consistency diagnostics after ECO: ${JSON.stringify(syncResult.diagnostics)}`,
    );

    const reparsedBoard = parseKiCadBoard(syncResult.pcbSource);
    assert.strictEqual(reparsedBoard.footprints.length, 2);
    const r1 = reparsedBoard.footprints.find((f) => f.refDes === "R1")!;
    const c1 = reparsedBoard.footprints.find((f) => f.refDes === "C1")!;
    assert.strictEqual(r1.value, "10k");
    assert.strictEqual(r1.libId, "Resistor_SMD:R_0603_1608Metric");
    assert.strictEqual(r1.pads.find((p) => p.number === "1")?.netName, "VIN");
    assert.strictEqual(r1.pads.find((p) => p.number === "2")?.netName, "VOUT");
    assert.strictEqual(c1.pads.find((p) => p.number === "1")?.netName, "VOUT");
    assert.strictEqual(c1.pads.find((p) => p.number === "2")?.netName, "GND");
  });

  it("handles 3-way wire junctions, command dispatch, no-connect ERC clearing, and string-initialized schematics", () => {
    const ctrl = new SchematicEditorController();
    // 3 non-collinear wires meeting at (12.7, 12.7) -> auto-inserts junction
    ctrl.addWire({ x: 0, y: 12.7 }, { x: 12.7, y: 12.7 }, "straight");
    ctrl.addWire({ x: 12.7, y: 12.7 }, { x: 12.7, y: 25.4 }, "straight");
    ctrl.addWire({ x: 12.7, y: 12.7 }, { x: 25.4, y: 25.4 }, "straight");
    assert.strictEqual(ctrl.getSchematic().junctions.length, 1);
    assert.deepStrictEqual(ctrl.getSchematic().junctions[0]?.at, [12.7, 12.7]);

    // Command execution & no-connect clearing K3002
    const icCtrl = new SchematicEditorController();
    icCtrl.execute({
      type: "place_symbol",
      spec: {
        libId: "Device:Opamp",
        refdes: "U1",
        value: "LM358",
        x: 25.4,
        y: 25.4,
        pins: [
          { number: "1", name: "+", x: -5.08, y: -2.54 },
          { number: "2", name: "-", x: -5.08, y: 2.54 },
          { number: "3", name: "OUT", x: 5.08, y: 0 },
        ],
      },
    });
    icCtrl.execute({ type: "add_label", name: "INP", x: 20.32, y: 22.86, kind: "local" });
    icCtrl.execute({ type: "add_label", name: "INP", x: 20.32, y: 27.94, kind: "local" });
    assert.strictEqual(icCtrl.runLiveErc().length, 1);
    icCtrl.execute({ type: "add_no_connect", x: 30.48, y: 25.4 });
    assert.strictEqual(icCtrl.runLiveErc().length, 0);

    // Re-load exported source into a new controller
    const reloaded = new SchematicEditorController(icCtrl.exportToKiCadSchematic());
    assert.strictEqual(reloaded.getSchematic().symbols.length, 1);
    assert.strictEqual(reloaded.getSchematic().noConnects.length, 1);
    assert.strictEqual(reloaded.runLiveErc().length, 0);
  });
});

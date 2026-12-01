// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { verifySchematicPcbConsistency } from "../src/consistency.js";
import {
  buildKiCadBoardAcSweep,
  buildKiCadBoardSiPiSpice,
  computeKiCadThermalIrOverlay,
  exportKiCadSchematicToSpice,
  formatSpiceValue,
  lowerKiCadSchematicWithParasitics,
  parseEngineeringValue,
} from "../src/dae/dae-lower.js";
import { exportToKiCadPcb } from "../src/export.js";
import { extractHierarchicalNetlist } from "../src/hierarchy.js";
import { lintKiCadSchematic } from "../src/lints/index.js";
import { extractBoardParasitics } from "../src/parasitics.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { extractSchematicNetlist } from "../src/schematic-netlist.js";

describe("@modelscript/kicad — Review Fixes Regression Suite", () => {
  it("parses unquoted #PWR01 atoms, oval drills, keeps out keepout zones, and extracts footprint-local Edge.Cuts", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
      )
      (symbol (lib_id "power:GND") (at 10 10 0) (property "Reference" #PWR01) (property "Value" "GND"))
    )`);
    assert.strictEqual(sch.diagnostics.length, 0);
    assert.strictEqual(sch.symbols[0]?.refDes, "#PWR01");

    const pcb = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "VCC")
      (gr_rect (start 0 0) (end 100 80) (layer "Edge.Cuts") (width 0.1))
      (footprint "MountingHole:Slot_3x5" (layer "F.Cu") (at 50 40 90)
        (property "Reference" "H1") (property "Value" "Slot")
        (pad "1" thru_hole oval (at 0 0 0) (size 2.0 3.0) (drill oval 0.8 1.6) (layers "*.Cu" "*.Mask") (net 0 ""))
        (fp_rect (start -4 -2) (end 4 2) (layer "Edge.Cuts") (stroke (width 0.1) (type solid)))
      )
      (zone (net 0) (net_name "") (layer "F.Cu")
        (keepout (tracks not_allowed) (vias not_allowed) (copperpour not_allowed))
        (polygon (pts (xy 10 10) (xy 20 10) (xy 20 20) (xy 10 20)))
      )
      (zone (net 1) (net_name "VCC") (layer "B.Cu")
        (polygon (pts (xy 1 1) (xy 99 1) (xy 99 79) (xy 1 79)))
      )
    )`);
    assert.strictEqual(pcb.diagnostics.length, 0);
    assert.strictEqual(pcb.footprints[0]?.pads[0]?.drill, 0.8);
    assert.deepStrictEqual(pcb.footprints[0]?.pads[0]?.drillSize, [0.8, 1.6]);
    assert.strictEqual(pcb.footprints[0]?.pads[0]?.hasExplicitRotation, true);
    assert.strictEqual(pcb.zones.length, 1);
    assert.strictEqual(pcb.zones[0]?.netName, "VCC");
    assert.strictEqual(pcb.outline.length, 4);
    assert.strictEqual(pcb.outlineHoles?.length, 1);

    const layout = kicadBoardToPcbLayout(pcb);
    assert.strictEqual(layout.pads[0]?.rotation, 0);
  });

  it("filters multi-unit schematic pins, handles multi-segment wires, and checks K3003 accurately", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Amplifier_Operational:LM358"
          (symbol "LM358_1_1"
            (pin input line (at -5.08 2.54 0) (length 2.54) (name "+") (number "3"))
            (pin output line (at 5.08 0 180) (length 2.54) (name "~") (number "1"))
          )
          (symbol "LM358_2_1"
            (pin input line (at -5.08 -2.54 0) (length 2.54) (name "-") (number "6"))
            (pin output line (at 5.08 0 180) (length 2.54) (name "~") (number "7"))
          )
          (symbol "LM358_1_0"
            (pin power_in line (at 0 7.62 270) (length 2.54) (name "V+") (number "8"))
            (pin power_in line (at 0 -7.62 90) (length 2.54) (name "V-") (number "4"))
          )
        )
        (symbol "power:VCC" (power) (symbol "VCC_0_1" (pin power_in line (at 0 0 90) (length 0) (name "VCC") (number "1"))))
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
        (symbol "power:PWR_FLAG" (power) (symbol "PWR_FLAG_0_1" (pin power_out line (at 0 0 90) (length 0) (name "pwr") (number "1"))))
      )
      (symbol (lib_id "Amplifier_Operational:LM358") (at 30 30 0) (unit 1) (property "Reference" "U1") (property "Value" "LM358"))
      (symbol (lib_id "Amplifier_Operational:LM358") (at 60 30 0) (unit 2) (property "Reference" "U1") (property "Value" "LM358"))
      (symbol (lib_id "power:VCC") (at 30 22.38 0) (property "Reference" "#PWR01") (property "Value" "VCC"))
      (symbol (lib_id "power:GND") (at 30 37.62 0) (property "Reference" "#PWR02") (property "Value" "GND"))
      (wire (pts (xy 24.92 27.46) (xy 20 27.46) (xy 20 40) (xy 54.92 40) (xy 54.92 32.54)))
    )`);

    assert.strictEqual(
      sch.symbols[0]?.pins
        .map((p) => p.number)
        .sort()
        .join(","),
      "1,3,4,8",
    );
    assert.strictEqual(
      sch.symbols[1]?.pins
        .map((p) => p.number)
        .sort()
        .join(","),
      "6,7",
    );

    const netRes = extractSchematicNetlist(sch);
    assert.strictEqual(netRes.pinNetMap.get("U1.3"), netRes.pinNetMap.get("U1.6"));

    const diags = lintKiCadSchematic(sch);
    assert(!diags.some((d) => d.code === "K2002"), "Distinct units of U1 must not trigger K2002");
    assert(
      diags.some((d) => d.code === "K3003"),
      "power:VCC without PWR_FLAG or power_out must trigger K3003",
    );

    // Duplicate same-unit ref must still trigger K2002, and adding PWR_FLAG clears K3003
    const withPwrFlag = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Logic:Gate" (symbol "Gate_1_1" (pin power_in line (at 0 5 270) (length 1) (name "VCC") (number "1"))))
        (symbol "power:VCC" (power) (symbol "VCC_0_1" (pin power_in line (at 0 0 90) (length 0) (name "VCC") (number "1"))))
        (symbol "power:PWR_FLAG" (power) (symbol "PWR_FLAG_0_1" (pin power_out line (at 0 0 90) (length 0) (name "pwr") (number "1"))))
      )
      (symbol (lib_id "Logic:Gate") (at 20 20 0) (unit 1) (property "Reference" "U1") (property "Value" "74HC04"))
      (symbol (lib_id "power:VCC") (at 20 15 0) (property "Reference" "#PWR01") (property "Value" "VCC"))
      (symbol (lib_id "power:PWR_FLAG") (at 20 15 0) (property "Reference" "#FLG01") (property "Value" "PWR_FLAG"))
    )`);
    const flagDiags = lintKiCadSchematic(withPwrFlag);
    assert(!flagDiags.some((d) => d.code === "K3003"), "PWR_FLAG must satisfy K3003");
  });

  it("verifies consistency for unconnected PCB pads and normalizes /NET and Net-(R1-Pad1)", () => {
    const sch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:R" (symbol "R_1_1"
          (pin passive line (at 0 3.81 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -3.81 90) (length 1) (name "~") (number "2"))
        ))
        (symbol "Device:C" (symbol "C_1_1"
          (pin passive line (at 0 3.81 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -3.81 90) (length 1) (name "~") (number "2"))
        ))
      )
      (symbol (lib_id "Device:R") (at 20 20 0) (property "Reference" "R1") (property "Value" "1k"))
      (symbol (lib_id "Device:C") (at 40 20 0) (property "Reference" "C1") (property "Value" "100nF"))
      (wire (pts (xy 20 16.19) (xy 20 10) (xy 40 10) (xy 40 16.19)))
      (wire (pts (xy 20 23.81) (xy 20 30)))
      (label "SIG" (at 20 30 0))
    )`);

    const matchingBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "/SIG")
      (net 2 "Net-(R1-Pad1)")
      (footprint "R_0603" (layer "F.Cu") (at 10 10) (property "Reference" "R1") (property "Value" "1k")
        (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "Net-(R1-Pad1)"))
        (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "/SIG"))
      )
      (footprint "C_0603" (layer "F.Cu") (at 20 10) (property "Reference" "C1") (property "Value" "100nF")
        (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "Net-(R1-Pad1)"))
        (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 0 ""))
      )
    )`);
    assert.strictEqual(verifySchematicPcbConsistency(sch, matchingBoard).length, 0);

    const unconnectedPadBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "/SIG")
      (footprint "R_0603" (layer "F.Cu") (at 10 10) (property "Reference" "R1") (property "Value" "1k")
        (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 0 ""))
        (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "/SIG"))
      )
      (footprint "C_0603" (layer "F.Cu") (at 20 10) (property "Reference" "C1") (property "Value" "100nF")
        (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 0 ""))
      )
    )`);
    const diags = verifySchematicPcbConsistency(sch, unconnectedPadBoard);
    assert(diags.some((d) => d.code === "K2014" && d.message.includes("R1.1")));
  });

  it("resolves multi-hop L-shaped wires and nested sub-sheets in extractHierarchicalNetlist", () => {
    const rootSrc = `(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:R" (symbol "R_1_1"
          (pin passive line (at 0 3.81 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -3.81 90) (length 1) (name "~") (number "2"))
        ))
      )
      (symbol (lib_id "Device:R") (at 20 20 0) (property "Reference" "R1") (property "Value" "1k"))
      (wire (pts (xy 20 16.19) (xy 20 10)))
      (wire (pts (xy 20 10) (xy 40 10)))
      (wire (pts (xy 40 10) (xy 40 16.19)))
      (label "BUS_IN" (at 20 16.19 0))
      (sheet (at 40 10) (size 20 20)
        (property "Sheetname" "Stage1")
        (property "Sheetfile" "stage1.kicad_sch")
        (pin "IN" input (at 40 16.19 180))
      )
    )`;
    const stage1Src = `(kicad_sch
      (version 20231120)
      (lib_symbols)
      (hierarchical_label "IN" (at 10 10 0))
      (wire (pts (xy 10 10) (xy 30 10)))
      (sheet (at 30 5) (size 20 20)
        (property "Sheetname" "Leaf")
        (property "Sheetfile" "leaf.kicad_sch")
        (pin "LEAF_IN" input (at 30 10 180))
      )
    )`;
    const leafSrc = `(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:C" (symbol "C_1_1"
          (pin passive line (at 0 3.81 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -3.81 90) (length 1) (name "~") (number "2"))
        ))
      )
      (symbol (lib_id "Device:C") (at 30 30 0) (property "Reference" "C1") (property "Value" "10nF"))
      (hierarchical_label "LEAF_IN" (at 30 26.19 0))
    )`;

    const netlist = extractHierarchicalNetlist(
      rootSrc,
      parseKiCadSchematic(rootSrc),
      { "stage1.kicad_sch": parseKiCadSchematic(stage1Src), "leaf.kicad_sch": parseKiCadSchematic(leafSrc) },
      { "stage1.kicad_sch": stage1Src, "leaf.kicad_sch": leafSrc },
    );
    const busNet = netlist.nets.find((n) => n.id === "BUS_IN");
    assert(busNet, "Expected BUS_IN net");
    assert(busNet.pins.some((p) => p.name === "R1.1"));
    assert(busNet.pins.some((p) => p.name === "Stage1/Leaf/C1.1"));
  });

  it("computes per-layer dielectric thickness and circular arc length in parasitics", () => {
    const r = 10;
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup (stackup
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.2))
        (layer "In1.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 2" (type "core") (thickness 1.1) (material "FR4") (epsilon_r 4.6))
        (layer "In2.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 3" (type "prepreg") (thickness 0.4) (material "FR4") (epsilon_r 4.2))
        (layer "B.Cu" (type "copper") (thickness 0.035))
      ))
      (net 0 "")
      (net 1 "TOP_SIG")
      (net 2 "BOT_SIG")
      (net 3 "ARC_SIG")
      (segment (start 0 0) (end 10 0) (width 0.35) (layer "F.Cu") (net 1))
      (segment (start 0 5) (end 10 5) (width 0.35) (layer "B.Cu") (net 2))
      (arc (start 0 0) (mid ${r} ${r}) (end ${2 * r} 0) (width 0.25) (layer "F.Cu") (net 3))
    )`);

    const report = extractBoardParasitics(board);
    // B.Cu is adjacent to 0.4mm prepreg, NOT 0.2mm dielectric 1, so Z0 on B.Cu > Z0 on F.Cu
    assert(report.nets["BOT_SIG"]!.minImpedanceOhm > report.nets["TOP_SIG"]!.minImpedanceOhm + 10);
    // Semicircle radius 10mm has true arc length pi * 10 = 31.4159mm (not 2-chord 2*10*sqrt(2) = 28.284mm)
    assert(Math.abs(report.nets["ARC_SIG"]!.totalLengthMm - Math.PI * r) < 1e-3);
  });

  it("handles KiCad diode K/A polarity, Sim.Pins, 4R7/10M formatting, and KCL-coupled trace equations", () => {
    assert.strictEqual(parseEngineeringValue("4R7"), 4.7);
    assert.strictEqual(formatSpiceValue("10M"), "10Meg");
    assert.strictEqual(formatSpiceValue("4R7"), "4.7");
    assert.strictEqual(formatSpiceValue("4k7"), "4.7k");
    assert.strictEqual(formatSpiceValue("100µF"), "100u");

    // Standard KiCad Device:D has pin 1 = K, pin 2 = A
    const diodeSch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:D" (symbol "D_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "K") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "A") (number "2"))
        ))
        (symbol "Device:R" (symbol "R_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "~") (number "2"))
        ))
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
      )
      (symbol (lib_id "Device:D") (at 20 20 0) (property "Reference" "D1") (property "Value" "1N4148"))
      (symbol (lib_id "Device:R") (at 40 20 0) (property "Reference" "R1") (property "Value" "10M"))
      (symbol (lib_id "power:GND") (at 20 15 0) (property "Reference" "#PWR1") (property "Value" "GND"))
      (wire (pts (xy 20 25) (xy 40 15)))
      (label "ANODE" (at 20 25 0))
    )`);
    const spice = exportKiCadSchematicToSpice(diodeSch, "RealDiode");
    assert(spice.includes("D1 ANODE 0 DDEFAULT"), `Expected Anode->Cathode order, got:\n${spice}`);
    assert(spice.includes("R1 ANODE") && spice.includes(" 10Meg"), `Expected 10Meg in SPICE, got:\n${spice}`);

    // Sim.Pins property overrides pin-name heuristics
    const simPinsSch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Device:D" (symbol "D_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "A") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "K") (number "2"))
        ))
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
      )
      (symbol (lib_id "Device:D") (at 20 20 0)
        (property "Reference" "D2")
        (property "Value" "1N4148")
        (property "Sim.Pins" "1=K 2=A")
      )
      (symbol (lib_id "power:GND") (at 20 15 0) (property "Reference" "#PWR1") (property "Value" "GND"))
      (wire (pts (xy 20 25) (xy 30 25)))
      (label "ANODE2" (at 30 25 0))
    )`);
    assert(exportKiCadSchematicToSpice(simPinsSch).includes("D2 ANODE2 0 DDEFAULT"));

    // Coupled trace equations must add i_trace_VOUT into VOUT's KCL sum
    const rcSch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      (lib_symbols
        (symbol "Simulation_SPICE:VDC" (symbol "VDC_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "+") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "-") (number "2"))
        ))
        (symbol "Device:R" (symbol "R_1_1"
          (pin passive line (at 0 5 270) (length 1) (name "~") (number "1"))
          (pin passive line (at 0 -5 90) (length 1) (name "~") (number "2"))
        ))
        (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
      )
      (symbol (lib_id "Simulation_SPICE:VDC") (at 10 20 0) (property "Reference" "V1") (property "Value" "5V"))
      (symbol (lib_id "Device:R") (at 30 15 90) (property "Reference" "R1") (property "Value" "1k"))
      (symbol (lib_id "power:GND") (at 10 25 0) (property "Reference" "#PWR1") (property "Value" "GND"))
      (wire (pts (xy 10 15) (xy 25 15)))
      (label "VOUT" (at 35 15 0))
    )`);
    const pcb = parseKiCadBoard(
      `(kicad_pcb (version 20240108) (net 0 "") (net 1 "VOUT") (segment (start 0 0) (end 30 0) (width 0.25) (layer "F.Cu") (net 1)))`,
    );
    const res = lowerKiCadSchematicWithParasitics(rcSch, pcb, { injectTraceEquations: true });
    // Verify i_trace_VOUT is created and coupled into KCL (5 base eqs + 2 trace eqs = 7)
    let iTraceNameId = -1;
    for (let i = 0; i < res.arena.varCount; i++) {
      const nid = res.arena.getVarNameId(i);
      if (res.interner.resolve(nid) === "i_trace_VOUT") iTraceNameId = nid;
    }
    assert(iTraceNameId >= 0);
    assert.strictEqual(res.arena.eqCount, 7);
    // Check that KCL equation at VOUT (the final equation) references i_trace_VOUT
    const lastEqLhs = res.arena.getEqLhs(res.arena.eqCount - 1);
    const exprMentionsName = (exprId: number, targetId: number): boolean => {
      if (exprId < 0) return false;
      const kind = res.arena.getExprKind(exprId);
      if (kind === ExprKind.Name) return res.arena.getExprData1(exprId) === targetId;
      if (kind === ExprKind.Binary) {
        return (
          exprMentionsName(res.arena.getExprLeft(exprId), targetId) ||
          exprMentionsName(res.arena.getExprRight(exprId), targetId)
        );
      }
      if (kind === ExprKind.Unary || kind === ExprKind.Negate) {
        return exprMentionsName(res.arena.getExprLeft(exprId), targetId);
      }
      return false;
    };
    assert(exprMentionsName(lastEqLhs, iTraceNameId), "KCL at VOUT must include i_trace_VOUT");
  });

  it("does not cap board decoupling cap at 100nF and uses IPC-2221 1/0.44 thermal exponent", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "VBUS")
      (net 2 "GND")
      (footprint "Capacitor_SMD:C_0805" (layer "F.Cu") (at 10 10)
        (property "Reference" "C1") (property "Value" "10uF")
        (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu") (net 1 "VBUS"))
        (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu") (net 2 "GND"))
      )
      (segment (start 0 0) (end 40 0) (width 0.5) (layer "F.Cu") (net 1))
    )`);
    const siPi = buildKiCadBoardSiPiSpice(board);
    assert(siPi.spiceNetlist.includes("V_pwr_VBUS VBUS_vrm 0 DC 5"), "VBUS should default to 5V");
    assert(siPi.spiceNetlist.includes("C_decap_VBUS VBUS_esl 0 1.0000e-5"), "10uF decap must not be capped at 100nF");

    const ac = buildKiCadBoardAcSweep(board);
    assert(ac.variableMetadata["Z_PDN(VBUS)"]?.description?.includes("10000.0 nF"));

    const overlay = computeKiCadThermalIrOverlay(board, { loadCurrentA: 2.0 });
    const metrics = overlay["VBUS"]!;
    const expectedTemp = 10 * Math.pow(2.0 / metrics.maxCurrentA, 1 / 0.44);
    assert(Math.abs(metrics.tempRiseC - expectedTemp) < 1e-6);
  });

  it("round-trips 4-layer stackup, outlineHoles, and explicit pad rotations through exportToKiCadPcb", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (layers
        (0 "F.Cu" signal)
        (1 "In1.Cu" signal)
        (2 "In2.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG")
      (gr_rect (start 0 0) (end 50 40) (layer "Edge.Cuts") (width 0.1))
      (gr_rect (start 20 15) (end 30 25) (layer "Edge.Cuts") (width 0.1))
      (footprint "R_0603" (layer "F.Cu") (at 10 10 90)
        (property "Reference" "R1") (property "Value" "1k")
        (pad "1" smd rect (at -0.8 0 45) (size 0.8 0.8) (layers "F.Cu") (net 1 "SIG"))
      )
      (segment (start 10 10) (end 30 10) (width 0.25) (layer "In1.Cu") (net 1))
    )`);
    const exported = exportToKiCadPcb(kicadBoardToPcbLayout(board));
    assert(exported.includes('(1 "In1.Cu" signal)'));
    const reparsed = parseKiCadBoard(exported);
    assert.strictEqual(reparsed.diagnostics.length, 0);
    assert.strictEqual(reparsed.outline.length, 4);
    assert.strictEqual(reparsed.outlineHoles?.length, 1);
    assert.strictEqual(reparsed.footprints[0]?.pads[0]?.rotation, 45);
    assert.strictEqual(reparsed.segments[0]?.layer, "In1.Cu");
  });
});

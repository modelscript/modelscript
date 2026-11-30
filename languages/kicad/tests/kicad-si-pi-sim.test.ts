// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  buildKiCadBoardAcSweep,
  buildKiCadBoardSiPiSpice,
  computeKiCadThermalIrOverlay,
  exportKiCadSchematicToSpice,
  listKiCadSimulatableNets,
  lowerKiCadSchematicWithParasitics,
} from "../src/dae/dae-lower.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

const ROUTED_MIXED_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "+5V")
  (net 2 "GND")
  (net 3 "DOT_CLOCK")
  (net 4 "DATA0")
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 20 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 1 "+5V"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 2 "GND"))
  )
  (segment (start 0 0) (end 80 0) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 5) (end 50 5) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 0 10) (end 60 10) (width 0.8) (layer "F.Cu") (net 1))
  (segment (start 0 15) (end 60 15) (width 1.0) (layer "B.Cu") (net 2))
)`;

const UNROUTED_PCB = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (net 3 "CLK")
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 10 10)
    (property "Reference" "R1")
    (property "Value" "1k")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 3 "CLK"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 40 10)
    (property "Reference" "R2")
    (property "Value" "1k")
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 3 "CLK"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "VCC"))
  )
)`;

const RC_SCH = `(kicad_sch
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
    (symbol "Device:C" (symbol "C_1_1"
      (pin passive line (at 0 5 270) (length 1) (name "~") (number "1"))
      (pin passive line (at 0 -5 90) (length 1) (name "~") (number "2"))
    ))
    (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
  )
  (symbol (lib_id "Simulation_SPICE:VDC") (at 10 20 0) (property "Reference" "V1") (property "Value" "5V"))
  (symbol (lib_id "Device:R") (at 30 15 90) (property "Reference" "R1") (property "Value" "1k"))
  (symbol (lib_id "Device:C") (at 45 20 0) (property "Reference" "C1") (property "Value" "10nF"))
  (symbol (lib_id "power:GND") (at 10 25 0) (property "Reference" "#PWR1") (property "Value" "GND"))
  (symbol (lib_id "power:GND") (at 45 25 0) (property "Reference" "#PWR2") (property "Value" "GND"))
  (wire (pts (xy 10 15) (xy 25 15)))
  (wire (pts (xy 35 15) (xy 45 15)))
  (label "VIN" (at 10 15 0))
  (label "VOUT" (at 45 15 0))
)`;

const RC_PAIRED_PCB = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "VOUT")
  (segment (start 0 0) (end 50 0) (width 0.25) (layer "F.Cu") (net 1))
)`;

describe("@modelscript/kicad — PCB SI/PI & Coupled Post-Layout SPICE Simulation", () => {
  it("synthesizes a multi-section RLGC SI/PI SPICE netlist for routed .kicad_pcb boards", () => {
    const board = parseKiCadBoard(ROUTED_MIXED_PCB);
    const res = buildKiCadBoardSiPiSpice(board);

    assert(res.selectedNets.some((n) => n.net === "DOT_CLOCK" && n.role === "signal"));
    assert(res.selectedNets.some((n) => n.net === "+5V" && n.role === "power"));
    assert(res.probeNodes.includes("DOT_CLOCK_near"));
    assert(res.probeNodes.includes("DOT_CLOCK_far"));
    assert(res.probeNodes.includes("N_5V_rail"));
    assert(res.spiceNetlist.includes("PULSE("));
    assert(res.spiceNetlist.includes(".TRAN "));
    assert(res.spiceNetlist.includes("R_tr_DOT_CLOCK_1"));
    assert(res.spiceNetlist.includes("L_tr_DOT_CLOCK_1"));
    assert(res.spiceNetlist.includes("C_decap_N_5V"));
    assert(res.stopTime > 0 && res.tstep > 0 && res.tstep < res.stopTime);
  });

  it("falls back to pad Manhattan estimates when a .kicad_pcb has no routed segments", () => {
    const board = parseKiCadBoard(UNROUTED_PCB);
    const res = buildKiCadBoardSiPiSpice(board);

    assert(res.selectedNets.some((n) => n.net === "CLK" && n.role === "signal"));
    assert(res.probeNodes.includes("CLK_near"));
    assert(res.probeNodes.includes("CLK_far"));
  });

  it("splices coupled PCB trace RLGC parasitics into schematic SPICE transient export", () => {
    const sch = parseKiCadSchematic(RC_SCH);
    const board = parseKiCadBoard(RC_PAIRED_PCB);
    const spice = exportKiCadSchematicToSpice(sch, "CoupledRC", {
      board,
      transient: true,
      stepSources: true,
      stopTime: 100e-6,
    });

    assert(spice.includes("R_trace_VOUT VOUT_drv VOUT_tr_mid"));
    assert(spice.includes("L_trace_VOUT VOUT_tr_mid VOUT"));
    assert(spice.includes("C_trace_VOUT_a VOUT_drv 0"));
    assert(spice.includes("C_trace_VOUT_b VOUT 0"));
    assert(spice.includes("PULSE(0 5"));
    assert(spice.includes(".TRAN "));
  });

  it("prioritizes and selects exact targetNets (case-insensitive) in buildKiCadBoardSiPiSpice", () => {
    const board = parseKiCadBoard(ROUTED_MIXED_PCB);
    const res = buildKiCadBoardSiPiSpice(board, { targetNets: ["data0"] });

    assert.strictEqual(res.selectedNets.length, 1);
    assert.strictEqual(res.selectedNets[0]!.net, "DATA0");
    assert.strictEqual(res.selectedNets[0]!.role, "signal");
    assert(res.probeNodes.includes("DATA0_near"));
    assert(res.probeNodes.includes("DATA0_far"));
    assert(!res.probeNodes.includes("DOT_CLOCK_near"));

    const resMixed = buildKiCadBoardSiPiSpice(board, { targetNets: ["data0", "+5v"] });
    assert.strictEqual(resMixed.selectedNets.length, 2);
    assert(resMixed.selectedNets.some((n) => n.net === "DATA0" && n.role === "signal"));
    assert(resMixed.selectedNets.some((n) => n.net === "+5V" && n.role === "power"));
  });

  it("lists all non-ground simulatable nets sorted by priority (routed and unrouted fallback)", () => {
    const routedBoard = parseKiCadBoard(ROUTED_MIXED_PCB);
    const routedNets = listKiCadSimulatableNets(routedBoard);

    assert.strictEqual(routedNets.length, 3);
    assert.strictEqual(routedNets[0]!.net, "DOT_CLOCK");
    assert.strictEqual(routedNets[0]!.role, "signal");
    assert.strictEqual(routedNets[1]!.net, "DATA0");
    assert.strictEqual(routedNets[1]!.role, "signal");
    assert.strictEqual(routedNets[2]!.net, "+5V");
    assert.strictEqual(routedNets[2]!.role, "power");
    assert(!routedNets.some((n) => n.net === "GND"));

    const unroutedBoard = parseKiCadBoard(UNROUTED_PCB);
    const unroutedNets = listKiCadSimulatableNets(unroutedBoard);
    assert.strictEqual(unroutedNets.length, 1);
    assert.strictEqual(unroutedNets[0]!.net, "CLK");
    assert.strictEqual(unroutedNets[0]!.role, "signal");
  });

  it("computes per-net DC IR drop, Joule power, IPC-2221 temp rise, and normalized heat overlay", () => {
    const board = parseKiCadBoard(ROUTED_MIXED_PCB);
    const overlay = computeKiCadThermalIrOverlay(board, { loadCurrentA: 1.0, ambientTempC: 25 });

    assert(overlay["DOT_CLOCK"]);
    assert(overlay["DATA0"]);
    assert(overlay["+5V"]);
    assert(overlay["GND"]);

    const clk = overlay["DOT_CLOCK"]!;
    const pwr = overlay["+5V"]!;
    assert(clk.irDropMv > 0);
    assert(clk.powerMw > 0);
    assert(clk.tempRiseC > 0);
    assert(clk.maxCurrentA > 0);
    assert(clk.normalizedHeat >= 0 && clk.normalizedHeat <= 1);
    // Narrow 0.25mm signal trace heats more than wider 0.8mm power trace at equal current
    assert(clk.tempRiseC > pwr.tempRiseC);
    assert.strictEqual(clk.normalizedHeat, 1);
    assert(pwr.normalizedHeat > 0 && pwr.normalizedHeat < 1);
  });

  it("computes logarithmic AC frequency sweep for signal S21 (dB) and power PDN impedance (Ohm)", () => {
    const board = parseKiCadBoard(ROUTED_MIXED_PCB);
    const ac = buildKiCadBoardAcSweep(board);

    assert.strictEqual(ac.frequenciesHz.length, 80);
    assert(Math.abs(ac.frequenciesHz[0]! - 1e6) < 1);
    assert(Math.abs(ac.frequenciesHz[79]! - 1e9) < 1e3);

    const s21Clk = ac.series["S21(DOT_CLOCK)"];
    const zPdn5v = ac.series["Z_PDN(N_5V)"];
    assert(s21Clk && s21Clk.length === 80);
    assert(zPdn5v && zPdn5v.length === 80);

    // At 1 MHz transfer is near 0 dB; at 1 GHz high-frequency attenuation is significant
    assert(s21Clk[0]! > -1.0 && s21Clk[0]! <= 0.1);
    assert(s21Clk[79]! < s21Clk[0]!);
    assert(zPdn5v.every((z) => Number.isFinite(z) && z > 0));
    assert.strictEqual(ac.variableMetadata["S21(DOT_CLOCK)"]?.unit, "dB");
    assert.strictEqual(ac.variableMetadata["Z_PDN(N_5V)"]?.unit, "Ohm");

    // Supports targetNets filtering
    const acFiltered = buildKiCadBoardAcSweep(board, { targetNets: ["data0"], points: 20 });
    assert.strictEqual(acFiltered.frequenciesHz.length, 20);
    assert.strictEqual(acFiltered.selectedNets.length, 1);
    assert.strictEqual(acFiltered.selectedNets[0]!.net, "DATA0");
    assert(acFiltered.series["S21(DATA0)"]?.length === 20);
  });

  it("injects coupled RLGC differential MNA equations when injectTraceEquations is true", () => {
    const sch = parseKiCadSchematic(RC_SCH);
    const board = parseKiCadBoard(RC_PAIRED_PCB);

    const baseRes = lowerKiCadSchematicWithParasitics(sch, board);
    const eqRes = lowerKiCadSchematicWithParasitics(sch, board, { injectTraceEquations: true });

    assert.strictEqual(eqRes.parasiticNetCount, baseRes.parasiticNetCount);
    assert.strictEqual(eqRes.arena.varCount, baseRes.arena.varCount + 2);
    assert.strictEqual(eqRes.arena.eqCount, baseRes.arena.eqCount + 2);

    // Verify trace state variable names exist in the interner
    const allNames: string[] = [];
    for (let i = 0; i < eqRes.arena.varCount; i++) {
      allNames.push(eqRes.interner.resolve(eqRes.arena.getVarNameId(i)));
    }
    assert(allNames.includes("i_trace_VOUT"));
    assert(allNames.includes("v_trace_VOUT"));
    assert(allNames.includes("R_trace_VOUT"));
    assert(allNames.includes("L_trace_VOUT"));
    assert(allNames.includes("C_trace_VOUT"));
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import { StlMonitor } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildEdaDiagramData, buildFsmDiagramData, buildSchematicDiagramData } from "../src/diagrams/index.js";
import { verifyFsmSafetyIc3 } from "../src/formal/index.js";
import { edifToDigitalIr, verilogToDigitalIr, vhdlToDigitalIr, type DigitalFsm } from "../src/ir/index.js";
import { evaluateWaveformStl, exportVcd, parseVcd } from "../src/waveform/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VHDL_FSM_PATH = path.resolve(__dirname, "../../../languages/vhdl/examples/03-traffic-light-fsm/fsm_traffic.vhd");

const VERILOG_HIER_ALU = `
module mux2(input a, input b, input sel, output y);
  assign y = sel ? b : a;
endmodule

module alu_top(
  input clk,
  input rst,
  input [3:0] a,
  input [3:0] b,
  input sel,
  output reg [3:0] acc,
  output wire y_mux
);
  wire [3:0] sum;
  assign sum = a + b;
  mux2 u_mux(.a(a[0]), .b(b[0]), .sel(sel), .y(y_mux));
  always @(posedge clk) begin
    if (rst) acc <= 4'b0000;
    else acc <= sum;
  end
endmodule
`;

const EDIF_NETLIST = `
(edif logic_demo
  (edifVersion 2 0 0)
  (edifLevel 0)
  (keywordMap (keywordLevel 0))
  (external PRIMS
    (edifLevel 0)
    (technology (numberDefinition))
    (cell NAND2
      (cellType GENERIC)
      (view netlist
        (viewType NETLIST)
        (interface
          (port A (direction INPUT))
          (port B (direction INPUT))
          (port Y (direction OUTPUT))))))
  (library WORK
    (edifLevel 0)
    (technology (numberDefinition))
    (cell TopLogic
      (cellType GENERIC)
      (view netlist
        (viewType NETLIST)
        (interface
          (port IN0 (direction INPUT))
          (port IN1 (direction INPUT))
          (port OUT0 (direction OUTPUT)))
        (contents
          (instance U1 (viewRef netlist (cellRef NAND2 (libraryRef PRIMS))))
          (net N0 (joined (portRef IN0) (portRef A (instanceRef U1))))
          (net N1 (joined (portRef IN1) (portRef B (instanceRef U1))))
          (net N2 (joined (portRef OUT0) (portRef Y (instanceRef U1))))))))
  (design TopDesign (cellRef TopLogic (libraryRef WORK))))
`;

describe("@modelscript/eda Phase 1: Unified Digital IR, Diagrams, VCD/STL & IC3 FSM Verification", () => {
  it("extracts Unified Digital IR and builds 2D Schematic DiagramData for hierarchical Verilog", () => {
    const design = verilogToDigitalIr(VERILOG_HIER_ALU);
    assert.equal(design.topModule, "alu_top");
    assert.equal(design.modules.length, 2);

    const diag = buildSchematicDiagramData(design);
    assert.ok(diag.nodes.length >= 9);
    assert.ok(diag.edges.length >= 6);
    assert.equal(diag.metadata?.["view"], "schematic");
  });

  it("extracts VHDL traffic-light FSM and builds FSM DiagramData with 4 states and transitions", () => {
    const vhdlText = fs.readFileSync(VHDL_FSM_PATH, "utf-8");
    const design = vhdlToDigitalIr(vhdlText);
    const mod = design.modules[0]!;
    assert.equal(mod.fsms.length, 1);

    const fsm = mod.fsms[0]!;
    assert.equal(fsm.resetState, "S_MAIN_GREEN");
    assert.equal(fsm.states.length, 4);
    assert.equal(fsm.transitions.length, 4);
    assert.deepEqual(fsm.unreachableStates, []);

    const fsmDiag = buildFsmDiagramData(fsm);
    assert.equal(fsmDiag.nodes.length, 4);
    assert.equal(fsmDiag.edges.length, 4);
    assert.equal(fsmDiag.metadata?.["view"], "fsm");

    const autoFsm = buildEdaDiagramData(vhdlText, "vhdl", "fsm");
    assert.equal(autoFsm.metadata?.["view"], "fsm");
  });

  it("extracts Unified Digital IR and schematic DiagramData from EDIF netlists", () => {
    const design = edifToDigitalIr(EDIF_NETLIST);
    assert.equal(design.topModule, "TopLogic");
    const diag = buildSchematicDiagramData(design);
    assert.ok(diag.nodes.some((n) => n.data?.["cellKind"] === "nand"));
    assert.ok(diag.edges.length >= 3);
  });

  it("round-trips 4-state digital waveforms through IEEE 1364 VCD and evaluates STL robustness", () => {
    const wf = {
      timescale: "1ns",
      times: [0, 10, 20, 30, 40],
      signals: [
        { name: "clk", width: 1, values: ["0", "1", "0", "1", "0"] },
        { name: "bus", width: 4, values: ["0001", "0011", "0111", "0100", "0010"] },
      ],
    };

    const vcd = exportVcd(wf, "tb");
    const parsed = parseVcd(vcd);
    assert.deepEqual(parsed.times, wf.times);
    assert.equal(parsed.signals[1]!.values[2], "0111");

    const safeFormula = StlMonitor.always([0, 40], StlMonitor.predicate("bus", "<=", 10));
    const safeRes = evaluateWaveformStl(parsed, safeFormula);
    assert.equal(safeRes.isSatisfied, true);
    assert.ok(safeRes.robustness >= 3);

    const violatedFormula = StlMonitor.always([0, 40], StlMonitor.predicate("bus", "<=", 5));
    const badRes = evaluateWaveformStl(parsed, violatedFormula);
    assert.equal(badRes.isSatisfied, false);
    assert.ok(badRes.robustness < 0);
  });

  it("formally proves FSM safety invariants and generates counterexample waveforms via IC3/PDR", () => {
    const fsm: DigitalFsm = {
      name: "traffic_ctrl",
      stateSignal: "state",
      clockSignal: "clk",
      resetState: "GREEN",
      states: [
        { name: "GREEN", isReset: true, mooreOutputs: { light: "001" } },
        { name: "YELLOW", mooreOutputs: { light: "010" } },
        { name: "RED", mooreOutputs: { light: "100" } },
        { name: "FAULT_LOCK", mooreOutputs: { light: "111" } },
      ],
      transitions: [
        { from: "GREEN", to: "YELLOW", condition: "timer" },
        { from: "YELLOW", to: "RED", condition: "timer" },
        { from: "RED", to: "GREEN", condition: "timer" },
      ],
      unreachableStates: ["FAULT_LOCK"],
    };

    // Unreachable fault state is formally proven safe
    const safeProof = verifyFsmSafetyIc3(fsm, ["FAULT_LOCK"]);
    assert.equal(safeProof.isProvenInvariant, true);

    // Reachable RED state yields concrete counterexample trace & waveform
    const cexProof = verifyFsmSafetyIc3(fsm, ["RED"]);
    assert.equal(cexProof.isProvenInvariant, false);
    assert.ok(cexProof.counterexampleStates);
    assert.equal(cexProof.counterexampleStates[0], "GREEN");
    assert.equal(cexProof.counterexampleStates[cexProof.counterexampleStates.length - 1], "RED");
    assert.ok(cexProof.counterexampleWaveform);
    assert.equal(cexProof.counterexampleWaveform.signals.length, 2);

    const cexDiag = buildFsmDiagramData(fsm, { counterexamplePath: cexProof.counterexampleStates });
    assert.ok(cexDiag.edges.some((e) => (e.attrs?.["line"] as { stroke?: string } | undefined)?.stroke === "#ef4444"));
  });
});

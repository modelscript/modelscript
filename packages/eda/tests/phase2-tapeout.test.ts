// SPDX-License-Identifier: AGPL-3.0-or-later

import { decodeGdsiiBinary } from "@modelscript/gdsii";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifySynthesisEquivalence } from "../src/formal/lec.js";
import { runRtlToGdsiiTapeout } from "../src/pnr/tapeout.js";
import { AIG_FALSE, AIG_TRUE, AigGraph, synthesizeVerilogToGateNetlist } from "../src/synth/index.js";

const ALU4_VERILOG = `
module alu4_reg(
  input clk,
  input rst,
  input [3:0] a,
  input [3:0] b,
  input [1:0] op,
  output reg [3:0] y,
  output wire eq
);
  wire [3:0] sum = a + b;
  wire [3:0] diff = a - b;
  wire [3:0] comb = (op == 2'b00) ? sum :
                    (op == 2'b01) ? diff :
                    (op == 2'b10) ? (a & b) : (a ^ b);
  assign eq = (a == b);

  always @(posedge clk) begin
    if (rst) y <= 4'b0000;
    else y <= comb;
  end
endmodule
`;

describe("@modelscript/eda Phase 2: RTL-to-GDSII Synthesis, SAT LEC, PnR & Tapeout", () => {
  it("performs structurally-hashed AIG construction and algebraic simplification", () => {
    const aig = new AigGraph();
    const a = aig.addPrimaryInput("a");
    const b = aig.addPrimaryInput("b");
    const ab1 = aig.and(a, b);
    const ab2 = aig.and(b, a);
    assert.equal(ab1, ab2);
    assert.equal(aig.and(a, aig.not(a)), AIG_FALSE);
    assert.equal(aig.or(a, aig.not(a)), AIG_TRUE);
  });

  it("synthesizes a 4-bit ALU + register and proves bit-exact equivalence via CDCL SAT LEC", () => {
    const { aig, netlist } = synthesizeVerilogToGateNetlist(ALU4_VERILOG);
    assert.equal(netlist.moduleName, "alu4_reg");
    assert.ok(netlist.gateCount >= 20, `Expected >= 20 gates, got ${netlist.gateCount}`);
    assert.ok(netlist.cells.some((c) => c.cellType === "DFFR_X1"));

    const lecPass = verifySynthesisEquivalence(aig, netlist);
    assert.equal(lecPass.equivalent, true, lecPass.summary);

    // Mutate one output buffer into an inverter and confirm SAT LEC catches the bug
    const mutated = {
      ...netlist,
      cells: netlist.cells.map((c) =>
        c.cellType === "BUF_X1" && c.outputs["Y"] === "eq" ? { ...c, cellType: "INV_X1" as const } : c,
      ),
    };
    const lecFail = verifySynthesisEquivalence(aig, mutated);
    assert.equal(lecFail.equivalent, false);
    assert.ok(lecFail.counterexample);
  });

  it("runs full end-to-end Verilog -> GDSII tapeout with zero overlaps, routing, DRC & PNG", () => {
    const result = runRtlToGdsiiTapeout(ALU4_VERILOG, {
      utilization: 0.65,
      verifyLec: true,
      renderPng: true,
      dieImageSize: 256,
    });

    assert.equal(result.lec?.equivalent, true);
    assert.ok(result.placement.cells.length === result.netlist.gateCount);
    assert.ok(result.routing.wires.length > 10);
    assert.ok(result.routing.totalWirelengthUm > 0);
    assert.ok(result.routing.viaCount > 0);

    // Verify zero horizontal overlaps in each legalized standard-cell row
    const byRow = new Map<number, typeof result.placement.cells>();
    for (const c of result.placement.cells) {
      const arr = byRow.get(c.rowIndex) ?? [];
      arr.push(c);
      byRow.set(c.rowIndex, arr);
    }
    for (const rowCells of byRow.values()) {
      rowCells.sort((a, b) => a.xDb - b.xDb);
      for (let i = 1; i < rowCells.length; i++) {
        const prev = rowCells[i - 1]!;
        const curr = rowCells[i]!;
        assert.ok(prev.xDb + prev.macro.widthDb <= curr.xDb, "Overlapping cells in row");
      }
    }

    // Verify binary GDSII round-trip and clean DRC
    const decoded = decodeGdsiiBinary(result.gdsBytes);
    assert.equal(decoded.name, "alu4_reg");
    const drcErrors = result.drcDiagnostics.filter((d) => d.severity === "error");
    assert.equal(drcErrors.length, 0, `Unexpected DRC errors: ${JSON.stringify(drcErrors)}`);

    // Verify rendered die-shot PNG
    assert.ok(result.diePng);
    assert.deepEqual([...result.diePng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  });
});

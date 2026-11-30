// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifySynthesisEquivalence } from "../src/formal/lec.js";
import { AIG_FALSE, AIG_TRUE, AigGraph, synthesizeVerilogToGateNetlist } from "../src/synth/index.js";

const ALU4_REG_VERILOG = `
module alu4_parity(
  input clk,
  input rst,
  input [3:0] a,
  input [3:0] b,
  input [1:0] op,
  output reg [3:0] y,
  output wire eq,
  output wire zero_flag
);
  wire [3:0] sum = a + b;
  wire [3:0] diff = a - b;
  wire [3:0] comb = (op == 2'b00) ? sum :
                    (op == 2'b01) ? diff :
                    (op == 2'b10) ? (a & b) : (a ^ b);
  assign eq = (a == b);
  assign zero_flag = ~(|comb);

  always @(posedge clk) begin
    if (rst) y <= 4'b0000;
    else y <= comb;
  end
endmodule
`;

const HIER_SUB_VERILOG = `
module ha_sub(input a, input b, output s, output c);
  assign s = a ^ b;
  assign c = a & b;
endmodule
`;

const HIER_TOP_VERILOG = `
module ripple_adder_reg(
  input clk,
  input rst,
  input [3:0] x,
  input [3:0] y,
  input cin,
  output reg [3:0] sum_q,
  output wire cout
);
  wire s0, c0, s1, c1, s2, c2, s3, c3;
  ha_sub u0(.a(x[0]), .b(y[0]), .s(s0), .c(c0));
  assign s1 = x[1] ^ y[1] ^ c0;
  assign c1 = (x[1] & y[1]) | (c0 & (x[1] ^ y[1]));
  assign s2 = x[2] ^ y[2] ^ c1;
  assign c2 = (x[2] & y[2]) | (c1 & (x[2] ^ y[2]));
  assign s3 = x[3] ^ y[3] ^ c2;
  assign c3 = (x[3] & y[3]) | (c2 & (x[3] ^ y[3]));
  assign cout = c3;

  always @(posedge clk) begin
    if (rst) sum_q <= 4'b0000;
    else sum_q <= {s3, s2, s1, s0};
  end
endmodule
`;

describe("@modelscript/eda WASM AIG Synthesis Kernel Parity", () => {
  it("matches pure-TS structural hashing, array growth, and rehashing bit-for-bit", () => {
    // Small initialCapacity forces repeated node growth & 0.7 load-factor rehashing in WASM
    const wasmAig = new AigGraph({ useWasm: true, initialCapacity: 16 });
    const tsAig = new AigGraph({ useWasm: false });

    try {
      assert.equal(wasmAig.isWasmBacked, true);
      assert.equal(tsAig.isWasmBacked, false);

      const buildWorkload = (aig: AigGraph) => {
        const pisW: number[] = [];
        const aVec: number[] = [];
        const bVec: number[] = [];
        for (let i = 0; i < 16; i++) {
          const ai = aig.addPrimaryInput(`a_${i}`);
          const bi = aig.addPrimaryInput(`b_${i}`);
          aVec.push(ai);
          bVec.push(bi);
          pisW.push(ai, bi);
        }

        // Algebraic identities & commutativity
        assert.equal(aig.and(aVec[0]!, AIG_FALSE), AIG_FALSE);
        assert.equal(aig.and(AIG_TRUE, aVec[0]!), aVec[0]!);
        assert.equal(aig.and(aVec[0]!, aVec[0]!), aVec[0]!);
        assert.equal(aig.and(aVec[0]!, aig.not(aVec[0]!)), AIG_FALSE);
        assert.equal(aig.and(aVec[0]!, bVec[0]!), aig.and(bVec[0]!, aVec[0]!));

        // Dead/unreachable cone to exercise sweep pruning
        const dead1 = aig.xor(aVec[1]!, bVec[1]!);
        const dead2 = aig.and(dead1, aVec[2]!);
        void dead2;

        // 16-bit ripple-carry add + sub + mux tree (~500+ AIG nodes)
        const sum = aig.add(aVec, bVec);
        const diff = aig.sub(aVec, bVec);
        const sel = aig.eq(aVec.slice(0, 4), bVec.slice(0, 4));
        for (let i = 0; i < 16; i++) {
          const outBit = aig.mux(sel, sum[i]!, diff[i]!);
          aig.addOutput(`out_${i}`, outBit);
        }
        aig.addOutput("const_out", AIG_TRUE);

        // Add sequential latch
        const q = aig.addPrimaryInput("reg_q", true);
        const d = aig.xor(q, sum[0]!);
        aig.addLatch({ name: "reg_q", qLit: q, dLit: d, clockNet: "clk" });
      };

      buildWorkload(wasmAig);
      buildWorkload(tsAig);

      assert.equal(wasmAig.nodes.length, tsAig.nodes.length);
      assert.ok(wasmAig.nodes.length > 300, `Expected >300 AIG nodes, got ${wasmAig.nodes.length}`);
      assert.deepEqual(wasmAig.nodes, tsAig.nodes);

      const wasmSweep = wasmAig.sweepAndLevelize();
      const tsSweep = tsAig.sweepAndLevelize();

      assert.equal(wasmSweep.liveCount, tsSweep.liveCount);
      assert.ok(wasmSweep.liveCount < wasmAig.nodes.length, "Dead cone nodes should be swept out");
      assert.deepEqual(wasmSweep.liveMask, tsSweep.liveMask);
      assert.deepEqual(wasmSweep.depth, tsSweep.depth);
      assert.deepEqual(wasmSweep.topoOrder, tsSweep.topoOrder);

      // Verify topological ordering & depth invariants on sweep result
      const posInTopo = new Map<number, number>();
      for (let i = 0; i < wasmSweep.topoOrder.length; i++) {
        posInTopo.set(wasmSweep.topoOrder[i]!, i);
      }
      for (const id of wasmSweep.topoOrder) {
        const node = wasmAig.nodes[id]!;
        if (node.kind === "pi") {
          assert.equal(wasmSweep.depth[id], 0);
        } else if (node.kind === "and") {
          const lId = node.left >>> 1;
          const rId = node.right >>> 1;
          if (lId > 0) assert.ok(posInTopo.get(lId)! < posInTopo.get(id)!);
          if (rId > 0) assert.ok(posInTopo.get(rId)! < posInTopo.get(id)!);
          const expectedDepth = 1 + Math.max(wasmSweep.depth[lId]!, wasmSweep.depth[rId]!);
          assert.equal(wasmSweep.depth[id], expectedDepth);
        }
      }
    } finally {
      wasmAig.dispose();
      tsAig.dispose();
    }
  });

  it("handles handle recycling, explicit dispose(), and post-dispose TS fallback safely", () => {
    for (let i = 0; i < 10; i++) {
      const g = new AigGraph({ useWasm: true, initialCapacity: 16 });
      assert.equal(g.isWasmBacked, true);
      const a = g.addPrimaryInput("a");
      const b = g.addPrimaryInput("b");
      const y = g.and(a, b);
      g.addOutput("y", y);
      const sweep = g.sweepAndLevelize();
      assert.equal(sweep.liveCount, 3);
      g.dispose();
      assert.equal(g.isWasmBacked, false);
      // Calling dispose twice is a safe no-op
      g.dispose();
    }

    // Post-dispose operations fall back cleanly to TS while preserving prior hash entries
    const g = new AigGraph({ useWasm: true });
    const a = g.addPrimaryInput("a");
    const b = g.addPrimaryInput("b");
    const abWasm = g.and(a, b);
    g.dispose();
    const abTs = g.and(b, a);
    assert.equal(abTs, abWasm);
    g.addOutput("y", abTs);
    const sweep = g.sweepAndLevelize();
    assert.equal(sweep.liveCount, 3);
    assert.deepEqual([...sweep.topoOrder], [a >>> 1, b >>> 1, abTs >>> 1]);
  });

  it("produces bit-for-bit identical synthesis AIGs, gate counts, cell areas, and logic depths", () => {
    const cases = [
      { name: "alu4_parity", verilog: ALU4_REG_VERILOG, options: {} },
      {
        name: "ripple_adder_reg",
        verilog: HIER_TOP_VERILOG,
        options: { extraSources: [HIER_SUB_VERILOG], topModule: "ripple_adder_reg" },
      },
    ];

    for (const tc of cases) {
      const wasmRes = synthesizeVerilogToGateNetlist(tc.verilog, { ...tc.options, useWasmAig: true });
      const tsRes = synthesizeVerilogToGateNetlist(tc.verilog, { ...tc.options, useWasmAig: false });

      try {
        assert.equal(wasmRes.aig.isWasmBacked, true);
        assert.equal(tsRes.aig.isWasmBacked, false);

        assert.equal(wasmRes.aig.nodes.length, tsRes.aig.nodes.length);
        assert.deepEqual(wasmRes.aig.nodes, tsRes.aig.nodes);

        const wasmSweep = wasmRes.aig.sweepAndLevelize();
        const tsSweep = tsRes.aig.sweepAndLevelize();
        assert.equal(wasmSweep.liveCount, tsSweep.liveCount);
        assert.deepEqual(wasmSweep.liveMask, tsSweep.liveMask);
        assert.deepEqual(wasmSweep.depth, tsSweep.depth);
        assert.deepEqual(wasmSweep.topoOrder, tsSweep.topoOrder);

        assert.equal(wasmRes.netlist.gateCount, tsRes.netlist.gateCount);
        assert.equal(wasmRes.netlist.cellAreaUm2, tsRes.netlist.cellAreaUm2);
        assert.equal(wasmRes.netlist.logicDepth, tsRes.netlist.logicDepth);
        assert.deepEqual(wasmRes.netlist.cells, tsRes.netlist.cells);

        const lec = verifySynthesisEquivalence(wasmRes.aig, wasmRes.netlist);
        assert.equal(lec.equivalent, true, `${tc.name} LEC failed: ${lec.summary}`);
      } finally {
        wasmRes.aig.dispose();
        tsRes.aig.dispose();
      }
    }
  });
});

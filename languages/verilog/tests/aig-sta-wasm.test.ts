// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseVerilog } from "../src/parser/index.js";
import {
  AIG_CONST_0,
  AIG_CONST_1,
  aigIsInv,
  aigNodeId,
  buildVerilogAig,
  checkVerilogEquivalence,
  runVerilogBmc,
  runVerilogSta,
} from "../src/solver/aig-sta-bmc.js";
import { VerilogSimulator } from "../src/solver/simulator.js";
import { compileVerilogToWasm, emitVerilogWasmBytes, emitVerilogWgslShader } from "../src/solver/wasm-codegen.js";

describe("Verilog AIG & Static Timing Analysis (STA)", () => {
  it("builds a structurally-hashed AIG with PIs, POs, latches, and shared AND nodes", () => {
    const design = parseVerilog(`
      module comb_strash (
        input a,
        input b,
        input c,
        output wire y1,
        output wire y2
      );
        wire ab1, ab2;
        and g1 (ab1, a, b);
        assign ab2 = b & a;
        assign y1 = ab1 & c;
        assign y2 = ~(ab2 & c);
      endmodule
    `);

    const aig = buildVerilogAig(design);
    assert.strictEqual(aig.topModuleName, "comb_strash");
    assert.strictEqual(aig.piCount, 3);
    assert.strictEqual(aig.poCount, 2);
    assert.strictEqual(aig.latchCount, 0);
    // (a & b) shared by ab1 & ab2, and ((a & b) & c) shared by y1 & y2 => only 2 AND nodes!
    assert.strictEqual(aig.andCount, 2);

    const y1Lit = aig.signals.get("y1")![0]!;
    const y2Lit = aig.signals.get("y2")![0]!;
    assert.strictEqual(aigNodeId(y1Lit), aigNodeId(y2Lit));
    assert.strictEqual(aigIsInv(y1Lit), false);
    assert.strictEqual(aigIsInv(y2Lit), true);
    assert.notStrictEqual(AIG_CONST_0, AIG_CONST_1);
  });

  it("runs STA forward/backward propagation and detects timing violations from netDelaysPs", () => {
    const design = parseVerilog(`
      module pipeline_chain (
        input clk,
        input a,
        input b,
        input c,
        input d,
        output reg q_out
      );
        wire n1, n2, n3;
        assign n1 = a & b;
        assign n2 = n1 | c;
        assign n3 = n2 ^ d;
        always @(posedge clk) begin
          q_out <= n3;
        end
      endmodule
    `);

    const fastSta = runVerilogSta(design, {
      gateDelayPs: 25,
      wireDelayPs: 5,
      clockPeriodPs: 1000,
      setupTimePs: 20,
    });
    assert.strictEqual(fastSta.timingMet, true);
    assert.strictEqual(fastSta.worstNegativeSlackPs, 0);
    assert.strictEqual(fastSta.totalNegativeSlackPs, 0);
    assert.ok(fastSta.maxArrivalPs > 0 && fastSta.maxArrivalPs < 980);
    assert.ok(fastSta.worstSlackPs > 0);
    assert.ok(fastSta.criticalPath.length >= 2);
    assert.strictEqual(fastSta.requiredPs["q_out"], 980);

    // Back-annotate heavy Elmore interconnect delay on net n2 -> exceeds 1000ps clock period
    const slowSta = runVerilogSta(design, {
      gateDelayPs: 25,
      wireDelayPs: 5,
      clockPeriodPs: 1000,
      setupTimePs: 20,
      netDelaysPs: { n2: 950 },
    });
    assert.strictEqual(slowSta.timingMet, false);
    assert.ok(slowSta.maxArrivalPs > 980, `Expected maxArrivalPs > 980, got ${slowSta.maxArrivalPs}`);
    assert.ok(slowSta.worstNegativeSlackPs < 0);
    assert.ok(slowSta.totalNegativeSlackPs < 0);
    assert.ok(slowSta.criticalPath.includes("n2"));
    assert.strictEqual(slowSta.slackPs["q_out"], slowSta.requiredPs["q_out"]! - slowSta.arrivalPs["q_out"]!);
  });
});

describe("Verilog Formal Equivalence Checking (Miter AIG + DPLL SAT)", () => {
  it("proves De Morgan equivalent circuits equal", () => {
    const designA = parseVerilog(`
      module dm_a (input a, input b, input c, output wire y, output wire z);
        assign y = ~(a & b);
        assign z = ~(a | c);
      endmodule
    `);
    const designB = parseVerilog(`
      module dm_b (input a, input b, input c, output wire y, output wire z);
        assign y = (~a) | (~b);
        assign z = (~a) & (~c);
      endmodule
    `);

    const eqRes = checkVerilogEquivalence(designA, designB);
    assert.strictEqual(eqRes.equivalent, true);
    assert.strictEqual(eqRes.counterexample, undefined);
  });

  it("proves non-trivial multi-bit arithmetic/mux equivalence and finds counterexample for buggy circuit", () => {
    const spec = parseVerilog(`
      module mux_add_spec (input [3:0] a, input [3:0] b, input sel, output wire [3:0] y);
        assign y = sel ? (a + b) : (a ^ b);
      endmodule
    `);
    const implOk = parseVerilog(`
      module mux_add_ok (input [3:0] a, input [3:0] b, input sel, output reg [3:0] y);
        always @(*) begin
          if (sel)
            y = b + a;
          else
            y = b ^ a;
        end
      endmodule
    `);
    assert.strictEqual(checkVerilogEquivalence(spec, implOk).equivalent, true);

    const implBuggy = parseVerilog(`
      module mux_add_buggy (input [3:0] a, input [3:0] b, input sel, output wire [3:0] y);
        assign y = sel ? (a + b) : (a | b);
      endmodule
    `);
    const bugRes = checkVerilogEquivalence(spec, implBuggy);
    assert.strictEqual(bugRes.equivalent, false);
    assert.ok(bugRes.counterexample !== undefined);

    // Verify counterexample actually produces different outputs in VerilogSimulator
    const simSpec = new VerilogSimulator(spec);
    const simBug = new VerilogSimulator(implBuggy);
    const snapSpec = simSpec.step(bugRes.counterexample);
    const snapBug = simBug.step(bugRes.counterexample);
    assert.notStrictEqual(snapSpec.values["y"], snapBug.values["y"]);
  });
});

describe("Verilog Bounded Model Checking (BMC)", () => {
  it("proves a bounded saturating counter invariant holds over maxCycles", () => {
    const design = parseVerilog(`
      module sat_counter (
        input clk,
        input rst,
        input en,
        output reg [3:0] count,
        output wire safe_ok
      );
        assign safe_ok = (count <= 4'd3);
        initial count = 4'd0;
        always @(posedge clk) begin
          if (rst)
            count <= 4'd0;
          else if (en && count < 4'd3)
            count <= count + 4'd1;
        end
      endmodule
    `);

    const res = runVerilogBmc(design, {
      propertySignal: "safe_ok",
      maxCycles: 8,
    });
    assert.strictEqual(res.holds, true);
    assert.strictEqual(res.depthChecked, 8);
    assert.strictEqual(res.counterexampleTrace, undefined);
  });

  it("finds a multi-cycle counterexample trace when counter reaches target state", () => {
    const design = parseVerilog(`
      module target_counter (
        input clk,
        input rst,
        input en,
        output reg [3:0] count,
        output wire hit
      );
        assign hit = (count == 4'd5);
        initial count = 4'd0;
        always @(posedge clk) begin
          if (rst)
            count <= 4'd0;
          else if (en)
            count <= count + 4'd1;
        end
      endmodule
    `);

    const res = runVerilogBmc(design, {
      forbiddenSignal: "hit",
      maxCycles: 8,
    });
    assert.strictEqual(res.holds, false);
    assert.ok(res.counterexampleTrace !== undefined);
    assert.strictEqual(res.counterexampleTrace.length, 6); // cycles 0..5
    assert.strictEqual(res.counterexampleTrace[0]!["count"], 0);
    assert.strictEqual(res.counterexampleTrace[5]!["count"], 5);
    assert.strictEqual(res.counterexampleTrace[5]!["hit"], 1);
  });
});

describe("Direct WebAssembly 1.0 & WGSL Codegen", () => {
  it("emits valid WASM 1.0 bytecode and matches VerilogSimulator on combinational ALU", async () => {
    const design = parseVerilog(`
      module alu_wasm (
        input [3:0] a,
        input [3:0] b,
        input [2:0] op,
        input sel,
        output reg [3:0] y,
        output wire zero,
        output wire lt_flag,
        output wire g_and,
        output wire [3:0] tern_mix
      );
        and g1 (g_and, a[0], b[0]);
        assign zero = (y == 4'b0000);
        assign lt_flag = (a < b);
        assign tern_mix = sel ? {a[1:0], b[1:0]} : (a * b);

        always @(*) begin
          case (op)
            3'b000: y = a + b;
            3'b001: y = a - b;
            3'b010: y = a & b;
            3'b011: y = a | b;
            3'b100: y = a ^ b;
            3'b101: y = ~a;
            3'b110: y = a << 1;
            3'b111: y = a >> 1;
            default: y = 4'b0000;
          endcase
        end
      endmodule
    `);

    const emitted = emitVerilogWasmBytes(design);
    assert.deepStrictEqual(Array.from(emitted.wasmBytes.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    assert.strictEqual(WebAssembly.validate(emitted.wasmBytes), true);
    assert.ok(emitted.signalMap.has("y"));
    assert.strictEqual(emitted.signalWidths.get("y"), 4);

    const wasmInst = await compileVerilogToWasm(design);
    const refSim = new VerilogSimulator(design);

    const vectors = [
      { a: 6, b: 5, op: 0, sel: 1 },
      { a: 8, b: 8, op: 0, sel: 0 },
      { a: 5, b: 9, op: 1, sel: 1 },
      { a: 12, b: 10, op: 2, sel: 0 },
      { a: 12, b: 10, op: 3, sel: 1 },
      { a: 12, b: 10, op: 4, sel: 0 },
      { a: 5, b: 0, op: 5, sel: 1 },
      { a: 11, b: 0, op: 6, sel: 0 },
      { a: 10, b: 13, op: 7, sel: 1 },
    ];

    for (const inputs of vectors) {
      const wSnap = wasmInst.step(inputs);
      const rSnap = refSim.step(inputs);
      for (const sig of ["y", "zero", "lt_flag", "g_and", "tern_mix"]) {
        assert.strictEqual(wSnap[sig], rSnap.values[sig], `Mismatch on ${sig} for ${JSON.stringify(inputs)}`);
        assert.strictEqual(wasmInst.getSignal(sig), rSnap.values[sig]);
      }
    }
  });

  it("emits valid WASM 1.0 bytecode and matches VerilogSimulator on 4-bit synchronous counter", async () => {
    const design = parseVerilog(`
      module counter4_wasm (
        input clk,
        input rst,
        input en,
        output reg [3:0] count,
        output wire max_flag
      );
        assign max_flag = (count == 4'hF);
        initial count = 4'b0000;
        always @(posedge clk) begin
          if (rst)
            count <= 4'b0000;
          else if (en)
            count <= count + 4'd1;
        end
      endmodule
    `);

    const wasmInst = await compileVerilogToWasm(design);
    const refSim = new VerilogSimulator(design);
    assert.strictEqual(WebAssembly.validate(wasmInst.wasmBytes), true);

    const seq: Array<Record<string, number>> = [
      { clk: 0, rst: 1, en: 0 },
      { clk: 1, rst: 1, en: 0 },
    ];
    for (let c = 0; c < 18; c++) {
      const en = c === 4 ? 0 : 1;
      seq.push({ clk: 0, rst: 0, en });
      seq.push({ clk: 1, rst: 0, en });
    }
    seq.push({ clk: 0, rst: 1, en: 1 });
    seq.push({ clk: 1, rst: 1, en: 1 });

    for (let i = 0; i < seq.length; i++) {
      const wOut = wasmInst.step(seq[i]);
      const rOut = refSim.step(seq[i]!);
      assert.strictEqual(wOut["count"], rOut.values["count"], `Step ${i} count mismatch`);
      assert.strictEqual(wOut["max_flag"], rOut.values["max_flag"], `Step ${i} max_flag mismatch`);
    }

    // Verify reset() restores initial state
    wasmInst.step({ clk: 0, rst: 0, en: 1 });
    wasmInst.step({ clk: 1, rst: 0, en: 1 });
    assert.strictEqual(wasmInst.getSignal("count"), 1);
    wasmInst.reset();
    assert.strictEqual(wasmInst.getSignal("count"), 0);
  });

  it("emits valid WGSL compute shader text for combinational and sequential kernels", () => {
    const design = parseVerilog(`
      module wgsl_dut (
        input clk,
        input rst,
        input [7:0] a,
        input [7:0] b,
        output reg [7:0] acc,
        output wire lt_out
      );
        assign lt_out = (a < b) ? 1'b1 : 1'b0;
        always @(posedge clk) begin
          if (rst)
            acc <= 8'd0;
          else
            acc <= acc + a;
        end
      endmodule
    `);

    const wgslDefault = emitVerilogWgslShader(design);
    assert.ok(wgslDefault.includes("@compute @workgroup_size(64)"));
    assert.ok(wgslDefault.includes("@builtin(global_invocation_id)"));
    assert.ok(wgslDefault.includes("var<storage, read_write> state : array<u32>;"));
    assert.ok(wgslDefault.includes("var<storage, read> prev_state : array<u32>;"));
    assert.ok(wgslDefault.includes("select("));
    assert.ok(wgslDefault.includes("fn main("));

    const wgslCustom = emitVerilogWgslShader(design, { workgroupSize: 128 });
    assert.ok(wgslCustom.includes("@compute @workgroup_size(128)"));
  });
});

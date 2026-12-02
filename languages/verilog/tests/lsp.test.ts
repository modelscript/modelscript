// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verilogIndexing } from "../src/indexing.js";
import { executeVerilogAction, getVerilogDocumentSymbols, getVerilogHover, validateVerilog } from "../src/lsp.js";

const SAMPLE_SRC = `module adder4 (
  input [3:0] a,
  input [3:0] b,
  output [3:0] sum
);
  assign sum = a + b;
endmodule
`;

describe("Verilog Indexing & LSP Services", () => {
  it("recognizes .v/.vh/.vl URIs and Verilog content in verilogIndexing", () => {
    assert.strictEqual(verilogIndexing.canIndex("alu.v", ""), true);
    assert.strictEqual(verilogIndexing.canIndex("defs.vh", ""), true);
    assert.strictEqual(verilogIndexing.canIndex("unknown.txt", SAMPLE_SRC), true);
    assert.strictEqual(verilogIndexing.canIndex("notes.md", "hello world"), false);
  });

  it("validates Verilog documents and reports LSP diagnostics", () => {
    const clean = validateVerilog(SAMPLE_SRC);
    assert.strictEqual(clean.filter((d) => d.severity === 1).length, 0);
    assert.strictEqual(clean.filter((d) => d.source === "modelscript-verilog").length, 0);

    const maskedClean = validateVerilog(
      `module m_mask(input [7:0] x, output [3:0] y); assign y = x & 8'h0F; endmodule`,
    );
    assert.strictEqual(
      maskedClean.filter((d) => d.source === "verilog-verifier").length,
      0,
      `Unexpected formal diagnostics on masked assign: ${JSON.stringify(maskedClean)}`,
    );

    const bad = validateVerilog(`module m (input a, output y); assign y = a & ghost; endmodule`);
    assert.ok(bad.some((d) => d.code === "VLOG2003" && d.source === "modelscript-verilog"));

    const protoAndCounterBad = validateVerilog(`
      module bad_rtl (
        input clk,
        input rst,
        input full,
        input req,
        output reg wr_en,
        output reg [2:0] cnt
      );
        always @(posedge clk) begin
          if (rst) begin
            wr_en <= 1'b0;
            cnt <= 3'd0;
          end else begin
            if (req) wr_en <= 1'b1;
            if (cnt < 4'd10) cnt <= cnt + 3'd1;
          end
        end
      endmodule
    `);
    assert.ok(
      protoAndCounterBad.some((d) => d.code === "HDL_PROTOCOL_VIOLATION" && d.source === "verilog-verifier"),
      `Expected HDL_PROTOCOL_VIOLATION in LSP diagnostics: ${JSON.stringify(protoAndCounterBad)}`,
    );
    assert.ok(
      protoAndCounterBad.some((d) => d.code === "HDL_COUNTER_OVERFLOW" && d.source === "verilog-verifier"),
      `Expected HDL_COUNTER_OVERFLOW in LSP diagnostics: ${JSON.stringify(protoAndCounterBad)}`,
    );
  });

  it("extracts hierarchical document symbols and contextual hover info", () => {
    const symbols = getVerilogDocumentSymbols(SAMPLE_SRC);
    assert.strictEqual(symbols.length, 1);
    assert.strictEqual(symbols[0]?.name, "adder4");
    assert.strictEqual(symbols[0]?.children?.length, 3);

    // Hover over port 'a' on line 1
    const hoverPort = getVerilogHover(SAMPLE_SRC, { line: 1, character: 15 });
    assert.ok(hoverPort?.contents.value.includes("Port `a`"));
    assert.ok(hoverPort?.contents.value.includes("[3:0]"));

    // Hover over built-in gate primitive 'nand'
    const gateSrc = `module g(input a, input b, output y); nand u1 (y, a, b); endmodule`;
    const hoverGate = getVerilogHover(gateSrc, { line: 0, character: 40 });
    assert.ok(hoverGate?.contents.value.includes("IEEE 1364 Primitive `nand`"));
  });

  it("executes LSP domain actions (lint, to_modelica, to_vhdl, to_dae, simulate)", async () => {
    const mo = (await executeVerilogAction("to_modelica", { content: SAMPLE_SRC })) as string;
    assert.ok(mo.includes("model adder4"));

    const vhdl = (await executeVerilogAction("to_vhdl", { content: SAMPLE_SRC })) as string;
    assert.ok(vhdl.includes("entity adder4 is"));

    const dae = (await executeVerilogAction("to_dae", { content: SAMPLE_SRC })) as {
      varCount: number;
      eqCount: number;
    };
    assert.ok(dae.varCount >= 3);
    assert.strictEqual(dae.eqCount, 1);

    const simTrace = (await executeVerilogAction("simulate", {
      content: SAMPLE_SRC,
      steps: [{ inputs: { a: 5, b: 6 } }],
    })) as Array<{ values: Record<string, number | undefined> }>;
    assert.strictEqual(simTrace[0]?.values["sum"], 11);

    const compiledTrace = (await executeVerilogAction("simulate_compiled", {
      content: SAMPLE_SRC,
      steps: [{ inputs: { a: 7, b: 8 } }],
    })) as Array<{ values: Record<string, number | undefined> }>;
    assert.strictEqual(compiledTrace[0]?.values["sum"], 15);

    const batchRes = (await executeVerilogAction("simulate_batch32", {
      content: SAMPLE_SRC,
      laneStimuli: [[{ inputs: { a: 1, b: 2 } }], [{ inputs: { a: 9, b: 3 } }]],
    })) as { laneCount: number };
    assert.strictEqual(batchRes.laneCount, 2);

    const amsRes = (await executeVerilogAction("simulate_ams", {
      content: SAMPLE_SRC,
      digitalOutput: "sum",
      tStart: 0,
      tEnd: 1e-7,
      dt: 5e-8,
      steps: [{ inputs: { a: 1, b: 0 } }, { inputs: { a: 1, b: 0 } }, { inputs: { a: 1, b: 0 } }],
    })) as { times: number[]; analog: Record<string, number[]> };
    assert.ok(amsRes.times.length >= 2);
    assert.ok((amsRes.analog["vout"]?.length ?? 0) >= 2);

    const actRes = (await executeVerilogAction("toggle_activity", {
      content: SAMPLE_SRC,
      steps: [{ inputs: { a: 0, b: 0 } }, { inputs: { a: 1, b: 0 } }],
    })) as { totalTransitions: number };
    assert.ok(actRes.totalTransitions >= 2);

    const staRes = (await executeVerilogAction("sta", {
      content: SAMPLE_SRC,
      clockPeriodPs: 1000,
    })) as { timingMet: boolean; maxArrivalPs: number };
    assert.strictEqual(staRes.timingMet, true);
    assert.ok(staRes.maxArrivalPs > 0);

    const codegenRes = (await executeVerilogAction("wasm_codegen", {
      content: SAMPLE_SRC,
    })) as { wasmByteLength: number; wgsl: string };
    assert.ok(codegenRes.wasmByteLength > 8);
    assert.ok(codegenRes.wgsl.includes("@compute"));
  });
});

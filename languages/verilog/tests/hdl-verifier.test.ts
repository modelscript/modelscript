// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FourValLattice, HDL_BUS_PROTOCOL, verifyVerilogModule } from "../src/index.js";

describe("Verilog Formal Abstract Verifier (verifyVerilogModule)", () => {
  it("verifies clean combinational and sequential RTL with zero diagnostics", () => {
    const res = verifyVerilogModule(`
      module clean_alu (
        input clk,
        input rst,
        input sel,
        input [3:0] a,
        input [3:0] b,
        output reg [3:0] q,
        output reg [4:0] sum
      );
        always_comb begin
          if (sel)
            sum = a + b;
          else
            sum = a;
        end

        always @(posedge clk) begin
          if (rst)
            q <= 4'd0;
          else
            q <= a;
        end
      endmodule
    `);

    assert.strictEqual(res.verified, true, `Expected clean verification, got: ${JSON.stringify(res.diagnostics)}`);
    assert.strictEqual(res.diagnostics.length, 0);
    assert.deepStrictEqual(res.moduleNames, ["clean_alu"]);
    assert.ok(res.cfgSummary.blockCount > 0);
  });

  describe("4-Value Logic Lattice & X/Z Propagation (HDL_X_PROPAGATION)", () => {
    it("detects explicit X/Z literal propagation into an output port", () => {
      const res = verifyVerilogModule(`
        module x_out (
          input a,
          output y
        );
          wire tmp;
          assign tmp = 1'bx;
          assign y = a | tmp;
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_X_PROPAGATION" && d.signalName === "y"),
        `Expected HDL_X_PROPAGATION on 'y', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects Z propagation from an undriven wire into an if branch condition", () => {
      const res = verifyVerilogModule(`
        module z_branch (
          input a,
          output reg y
        );
          wire floating_sel;
          always_comb begin
            if (floating_sel)
              y = a;
            else
              y = 1'b0;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_X_PROPAGATION"),
        `Expected HDL_X_PROPAGATION on branch condition, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects uninitialized reg X propagation into a case selector", () => {
      const res = verifyVerilogModule(`
        module x_case (
          input a,
          output reg y
        );
          reg uninit_sel;
          always @(*) begin
            case (uninit_sel)
              1'b0: y = a;
              default: y = 1'b0;
            endcase
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_X_PROPAGATION"),
        `Expected HDL_X_PROPAGATION on case selector, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("respects IEEE 1364 4-value masking (0 & X = 0, 1 | X = 1)", () => {
      assert.strictEqual(FourValLattice.and(FourValLattice.ZERO, FourValLattice.X).isDefinitelyZero(), true);
      assert.strictEqual(FourValLattice.or(FourValLattice.ONE, FourValLattice.Z).isDefinitelyOne(), true);

      const res = verifyVerilogModule(`
        module masked_x (
          output y0,
          output y1
        );
          assign y0 = 1'b0 & 1'bx;
          assign y1 = 1'b1 | 1'bz;
        endmodule
      `);

      assert.strictEqual(
        res.verified,
        true,
        `Expected 4-value masking to suppress X/Z, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });
  });

  describe("Unintended Latch Inference (HDL_INFERRED_LATCH)", () => {
    it("flags missing else branch in always_comb", () => {
      const res = verifyVerilogModule(`
        module latch_if (
          input en,
          input [3:0] d,
          output reg [3:0] q
        );
          always_comb begin
            if (en)
              q = d;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_INFERRED_LATCH" && d.signalName === "q"),
        `Expected HDL_INFERRED_LATCH for 'q', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("flags case statement without default in always @(*)", () => {
      const res = verifyVerilogModule(`
        module latch_case (
          input [1:0] sel,
          output reg [3:0] out_val
        );
          always @(*) begin
            case (sel)
              2'd0: out_val = 4'd1;
              2'd1: out_val = 4'd2;
            endcase
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_INFERRED_LATCH" && d.signalName === "out_val"),
        `Expected HDL_INFERRED_LATCH for 'out_val', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("does not flag latch when default assignment precedes if/case in always_comb", () => {
      const res = verifyVerilogModule(`
        module no_latch_default_assign (
          input en,
          input [3:0] d,
          output reg [3:0] q
        );
          always_comb begin
            q = 4'd0;
            if (en)
              q = d;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
    });

    it("does not flag latch for sequential always @(posedge clk) flip-flop without else", () => {
      const res = verifyVerilogModule(`
        module seq_dff_enable (
          input clk,
          input en,
          input [3:0] d,
          output reg [3:0] q
        );
          always @(posedge clk) begin
            if (en)
              q <= d;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
    });
  });

  describe("Bit-Width Truncation & Shift UB (HDL_BITWIDTH_TRUNCATION, HDL_SHIFT_UB)", () => {
    it("detects bit-width truncation when assigning 20 to 4-bit reg [3:0] a", () => {
      const res = verifyVerilogModule(`
        module trunc_test (
          output reg [3:0] a
        );
          always_comb begin
            a = 20;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_BITWIDTH_TRUNCATION" && d.signalName === "a"),
        `Expected HDL_BITWIDTH_TRUNCATION for 'a', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects signed bit-width overflow on signed [3:0] signal", () => {
      const res = verifyVerilogModule(`
        module signed_trunc (
          output reg signed [3:0] s
        );
          always_comb begin
            s = 10;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_BITWIDTH_TRUNCATION" && d.signalName === "s"),
        `Expected HDL_BITWIDTH_TRUNCATION for 's', got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("detects shift UB when shift amount >= operand bit-width", () => {
      const res = verifyVerilogModule(`
        module shift_ub_test (
          input [7:0] x,
          output reg [7:0] y
        );
          always_comb begin
            y = x << 8;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_SHIFT_UB"),
        `Expected HDL_SHIFT_UB, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });

    it("accepts in-bounds shift within operand bit-width", () => {
      const res = verifyVerilogModule(`
        module shift_safe_test (
          input [3:0] x,
          output reg [7:0] y
        );
          always_comb begin
            y = x << 2;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
    });
  });

  describe("KnownBitsDomain Exact Width Proofs", () => {
    it("suppresses false-positive HDL_BITWIDTH_TRUNCATION on lossless bit-masks, shifts, and slices", () => {
      const res = verifyVerilogModule(`
        module lossless_masks (
          input [7:0] x,
          output [3:0] y_hex,
          output [3:0] y_bin,
          output [3:0] y_shr,
          output [3:0] y_or,
          output [3:0] y_slice,
          output [3:0] y_chain
        );
          wire [7:0] masked_chain;
          assign y_hex = x & 8'h0F;
          assign y_bin = x & 8'b0000_1111;
          assign y_shr = x >> 4;
          assign y_or = (x & 8'h0C) | 8'h03;
          assign y_slice = x[3:0];
          assign y_chain = masked_chain;
          assign masked_chain = x & 8'h0F;
        endmodule
      `);

      const truncs = res.diagnostics.filter((d) => d.code === "HDL_BITWIDTH_TRUNCATION");
      assert.strictEqual(truncs.length, 0, `Expected 0 truncation warnings, got: ${JSON.stringify(truncs)}`);
      assert.strictEqual(res.verified, true, `Unexpected diagnostics: ${JSON.stringify(res.diagnostics)}`);
    });

    it("still flags genuine lossy truncations when upper bits are not proved zero", () => {
      const res = verifyVerilogModule(`
        module lossy_masks (
          input [7:0] x,
          output [3:0] y_wide_mask,
          output [3:0] y_shr2,
          output [3:0] y_carry
        );
          assign y_wide_mask = x & 8'h1F;
          assign y_shr2 = x >> 2;
          assign y_carry = (x & 8'h0F) + 8'h01;
        endmodule
      `);

      const truncs = res.diagnostics.filter((d) => d.code === "HDL_BITWIDTH_TRUNCATION");
      assert.ok(
        truncs.some((d) => d.signalName === "y_wide_mask"),
        `Expected truncation on y_wide_mask: ${JSON.stringify(truncs)}`,
      );
      assert.ok(
        truncs.some((d) => d.signalName === "y_shr2"),
        `Expected truncation on y_shr2: ${JSON.stringify(truncs)}`,
      );
      assert.ok(
        truncs.some((d) => d.signalName === "y_carry"),
        `Expected truncation on y_carry: ${JSON.stringify(truncs)}`,
      );
    });
  });

  describe("TypestateDomain Hardware Bus/Reset Protocols (HDL_BUS_PROTOCOL)", () => {
    it("exports HDL_BUS_PROTOCOL and flags unguarded FIFO push-when-full and pop-when-empty", () => {
      assert.strictEqual(HDL_BUS_PROTOCOL.name, "HDL_BUS_PROTOCOL");

      const res = verifyVerilogModule(`
        module fifo_client_bug (
          input clk,
          input rst,
          input full,
          input empty,
          input push_req,
          input pop_req,
          output reg wr_en,
          output reg rd_en
        );
          always @(posedge clk) begin
            if (rst) begin
              wr_en <= 1'b0;
              rd_en <= 1'b0;
            end else begin
              if (push_req)
                wr_en <= 1'b1;
              else
                wr_en <= 1'b0;

              if (pop_req)
                rd_en <= 1'b1;
              else
                rd_en <= 1'b0;
            end
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      const proto = res.diagnostics.filter((d) => d.code === "HDL_PROTOCOL_VIOLATION");
      assert.ok(
        proto.some((d) => d.signalName === "wr_en" && d.message.includes("full")),
        `Expected wr_en protocol violation: ${JSON.stringify(proto)}`,
      );
      assert.ok(
        proto.some((d) => d.signalName === "rd_en" && d.message.includes("empty")),
        `Expected rd_en protocol violation: ${JSON.stringify(proto)}`,
      );
    });

    it("accepts properly guarded FIFO push/pop and reset/ready-gated AXI stream", () => {
      const res = verifyVerilogModule(`
        module bus_safe (
          input clk,
          input rst,
          input full,
          input empty,
          input push_req,
          input pop_req,
          input m_axis_tready,
          input send,
          output reg wr_en,
          output reg rd_en,
          output reg m_axis_tvalid
        );
          always @(posedge clk) begin
            if (rst) begin
              wr_en <= 1'b0;
              rd_en <= 1'b0;
              m_axis_tvalid <= 1'b0;
            end else begin
              if (push_req && !full)
                wr_en <= 1'b1;
              else
                wr_en <= 1'b0;

              if (pop_req && !empty)
                rd_en <= 1'b1;
              else
                rd_en <= 1'b0;

              if (send && m_axis_tready)
                m_axis_tvalid <= 1'b1;
              else if (m_axis_tready)
                m_axis_tvalid <= 1'b0;
            end
          end
        endmodule
      `);

      assert.strictEqual(res.verified, true, `Unexpected protocol diagnostics: ${JSON.stringify(res.diagnostics)}`);
    });

    it("flags unguarded AXI stream valid assertion without ready/reset gating", () => {
      const res = verifyVerilogModule(`
        module axis_bug (
          input clk,
          input rst,
          input tready,
          input send,
          output reg tvalid
        );
          always @(posedge clk) begin
            if (rst)
              tvalid <= 1'b0;
            else if (send)
              tvalid <= 1'b1;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      assert.ok(
        res.diagnostics.some((d) => d.code === "HDL_PROTOCOL_VIOLATION" && d.signalName === "tvalid"),
        `Expected HDL_PROTOCOL_VIOLATION on tvalid, got: ${JSON.stringify(res.diagnostics)}`,
      );
    });
  });

  describe("Level 2 Counter/FSM CHC CEGAR (HDL_COUNTER_OVERFLOW)", () => {
    it("proves bounded clocked counter safe (Green) via runCegarRefinement", () => {
      const res = verifyVerilogModule(`
        module safe_bounded_counter (
          input clk,
          input rst,
          output reg [3:0] cnt
        );
          always_ff @(posedge clk) begin
            if (rst)
              cnt <= 4'd0;
            else if (cnt < 4'd10)
              cnt <= cnt + 4'd1;
          end
        endmodule
      `);

      assert.strictEqual(res.verified, true, `Expected safe counter proof, got: ${JSON.stringify(res.diagnostics)}`);
      assert.ok(res.cegarOutcomes && res.cegarOutcomes.length >= 1);
      assert.strictEqual(res.cegarOutcomes[0]?.classification, "green");
    });

    it("witnesses counter and array index overflow (Red) with concrete counterexample", () => {
      const res = verifyVerilogModule(`
        module buggy_counter_and_array (
          input clk,
          input rst,
          output reg [2:0] cnt,
          output reg [3:0] ptr,
          output reg [7:0] dout
        );
          reg [7:0] mem [0:7];
          always @(posedge clk) begin
            if (rst) begin
              cnt <= 3'd0;
              ptr <= 4'd0;
              dout <= 8'd0;
            end else begin
              if (cnt < 4'd10)
                cnt <= cnt + 3'd1;
              if (ptr < 4'd10) begin
                dout <= mem[ptr];
                ptr <= ptr + 4'd1;
              end
            end
          end
        endmodule
      `);

      assert.strictEqual(res.verified, false);
      const ovfs = res.diagnostics.filter((d) => d.code === "HDL_COUNTER_OVERFLOW");
      assert.ok(
        ovfs.some((d) => d.signalName === "cnt" && d.counterexample?.["cnt"] === 8),
        `Expected cnt=8 witness, got: ${JSON.stringify(ovfs)}`,
      );
      assert.ok(
        ovfs.some((d) => d.signalName === "ptr" && d.counterexample?.["ptr"] === 8),
        `Expected ptr=8 witness, got: ${JSON.stringify(ovfs)}`,
      );
      assert.ok(res.cegarOutcomes?.some((o) => o.classification === "red"));
    });
  });
});

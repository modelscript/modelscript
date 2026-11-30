// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, Causality, DAEBuilder, EqKind, VarType, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseVerilog } from "../src/parser/index.js";
import {
  CompiledVerilogSimulator,
  compileVerilogDesign,
  simulateVerilogBatch32,
} from "../src/solver/compiled-simulator.js";
import {
  A2DConnectModule,
  D2AConnectModule,
  MixedSignalCoSimulator,
  createDaeAnalogBlock,
  createRcFilterAnalogBlock,
} from "../src/solver/mixed-signal.js";
import { type SimulationStepStimulus, VerilogSimulator } from "../src/solver/simulator.js";

function assertSnapshotsEqual(
  compiled: ReturnType<CompiledVerilogSimulator["run"]>,
  reference: ReturnType<VerilogSimulator["run"]>,
  label: string,
): void {
  assert.strictEqual(compiled.length, reference.length, `${label}: step count mismatch`);
  for (let i = 0; i < reference.length; i++) {
    const c = compiled[i]!;
    const r = reference[i]!;
    assert.strictEqual(c.step, r.step, `${label} step ${i}: step number mismatch`);
    assert.strictEqual(c.time, r.time, `${label} step ${i}: time mismatch`);
    assert.deepStrictEqual(c.signals, r.signals, `${label} step ${i}: signals mismatch`);
    assert.deepStrictEqual(c.values, r.values, `${label} step ${i}: values mismatch`);
  }
}

describe("Levelized-IR Compiled/JIT Verilog Simulator", () => {
  it("matches VerilogSimulator 1:1 on combinational ALU and gate primitives (including 4-state X/Z)", () => {
    const design = parseVerilog(`
      module alu_and_gates (
        input [3:0] a,
        input [3:0] b,
        input [2:0] op,
        input oe,
        output reg [3:0] y,
        output wire zero,
        output wire carry_and,
        output tri y0_tri
      );
        wire g_and;
        and g1 (g_and, a[0], b[0]);
        assign carry_and = g_and;
        assign zero = (y == 4'b0000);
        bufif1 g2 (y0_tri, y[0], oe);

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

    const kernel = compileVerilogDesign(design);
    assert.strictEqual(kernel.isFallback, false);
    assert.ok(kernel.combLevels.length >= 1);

    const steps: SimulationStepStimulus[] = [
      { time: 1, inputs: { a: 6, b: 5, op: 0, oe: 1 } },
      { time: 2, inputs: { a: 5, b: 5, op: 1, oe: 1 } },
      { time: 3, inputs: { a: "1100", b: "1010", op: 2, oe: 1 } },
      { time: 4, inputs: { a: "1100", b: "1010", op: 3, oe: 0 } },
      { time: 5, inputs: { a: "1100", b: "1010", op: 4, oe: 1 } },
      { time: 6, inputs: { a: "0101", b: 0, op: 5, oe: 1 } },
      { time: 7, inputs: { a: "0011", b: 0, op: 6, oe: 1 } },
      { time: 8, inputs: { a: "1010", b: 0, op: 7, oe: 1 } },
      // 4-state X/Z controlling value & tri-state tests
      { time: 9, inputs: { a: "000X", b: "0000", op: 2, oe: 1 } },
      { time: 10, inputs: { a: "110Z", b: "0001", op: 0, oe: 0 } },
    ];

    const compiledSim = new CompiledVerilogSimulator(design);
    const refSim = new VerilogSimulator(design);
    assert.strictEqual(compiledSim.isFallback, false);

    const cTrace = compiledSim.run(steps);
    const rTrace = refSim.run(steps);
    assertSnapshotsEqual(cTrace, rTrace, "ALU+Gates");

    // Verify reset() restores initial state and reproduces identical trace
    compiledSim.reset();
    const cTrace2 = compiledSim.run(steps);
    assertSnapshotsEqual(cTrace2, rTrace, "ALU+Gates after reset");
  });

  it("matches VerilogSimulator 1:1 on 4-bit synchronous counter with reset", () => {
    const design = parseVerilog(`
      module counter4 (
        input clk,
        input rst,
        input en,
        output reg [3:0] count,
        output wire max_flag
      );
        assign max_flag = (count == 4'hF);
        initial begin
          count = 4'b0000;
        end
        always @(posedge clk) begin
          if (rst)
            count <= 4'b0000;
          else if (en)
            count <= count + 4'd1;
        end
      endmodule
    `);

    const steps: SimulationStepStimulus[] = [
      { inputs: { clk: 0, rst: 1, en: 0 } },
      { inputs: { clk: 1, rst: 1, en: 0 } },
    ];
    for (let cycle = 0; cycle < 20; cycle++) {
      const en = cycle === 5 ? 0 : 1;
      steps.push({ inputs: { clk: 0, rst: 0, en } });
      steps.push({ inputs: { clk: 1, rst: 0, en } });
    }
    // Pulse reset again
    steps.push({ inputs: { clk: 0, rst: 1, en: 1 } });
    steps.push({ inputs: { clk: 1, rst: 1, en: 1 } });

    const compiledSim = new CompiledVerilogSimulator(design);
    const refSim = new VerilogSimulator(design);
    assert.strictEqual(compiledSim.isFallback, false);

    const cTrace = compiledSim.run(steps);
    const rTrace = refSim.run(steps);
    assertSnapshotsEqual(cTrace, rTrace, "Counter4");

    assert.strictEqual(compiledSim.getSignalNumber("count"), 0);
    assert.strictEqual(compiledSim.getSignal("count").toBitString(), "0000");

    // Verify step() accepts SimulationStepStimulus directly as well
    compiledSim.reset();
    const s0 = compiledSim.step({ time: 10, inputs: { clk: 0, rst: 0, en: 1 } });
    const s1 = compiledSim.step({ time: 20, inputs: { clk: 1, rst: 0, en: 1 } });
    assert.strictEqual(s0.time, 10);
    assert.strictEqual(s1.time, 20);
    assert.strictEqual(compiledSim.getSignalNumber("count"), 1);
  });

  it("matches VerilogSimulator 1:1 on multi-bit bitwise, arithmetic, shift, slice, concat, and ternary expressions", () => {
    const design = parseVerilog(`
      module sub_adder #(parameter W = 8) (
        input [W-1:0] x,
        input [W-1:0] y,
        output wire [W-1:0] sum
      );
        assign sum = x + y;
      endmodule

      module expr_suite (
        input [7:0] a,
        input [7:0] b,
        input sel,
        output wire [7:0] arith_mul,
        output wire [7:0] arith_div,
        output wire [7:0] arith_mod,
        output wire [7:0] bit_xnor,
        output wire [7:0] shift_res,
        output wire [7:0] concat_slice,
        output wire [7:0] tern_out,
        output wire [7:0] hier_sum,
        output wire cmp_lt,
        output wire cmp_eq_case,
        output wire red_xor
      );
        sub_adder #(.W(8)) u_add (.x(a), .y(b), .sum(hier_sum));

        assign arith_mul = a * b;
        assign arith_div = a / (b | 8'h01);
        assign arith_mod = a % (b | 8'h01);
        assign bit_xnor = a ~^ b;
        assign shift_res = (a << 2) ^ (b >> 1);
        assign concat_slice = {a[3:0], b[7:4]};
        assign tern_out = sel ? {2{a[3:0]}} : (a - b);
        assign cmp_lt = (a < b);
        assign cmp_eq_case = (a === b);
        assign red_xor = ^a;
      endmodule
    `);

    const steps: SimulationStepStimulus[] = [
      { inputs: { a: 0x35, b: 0x12, sel: 1 } },
      { inputs: { a: 0x35, b: 0x12, sel: 0 } },
      { inputs: { a: 0xff, b: 0xff, sel: 0 } },
      { inputs: { a: 0x0a, b: 0x2b, sel: 1 } },
      { inputs: { a: "1010_0101", b: "1010_0101", sel: 0 } },
      { inputs: { a: "101X_0101", b: "101X_0101", sel: "X" } },
      { inputs: { a: "1111_0000", b: "0000_1111", sel: "Z" } },
    ];

    const compiledSim = new CompiledVerilogSimulator(design);
    const refSim = new VerilogSimulator(design);
    assert.strictEqual(compiledSim.isFallback, false);

    assertSnapshotsEqual(compiledSim.run(steps), refSim.run(steps), "MultiBitExprSuite");
  });

  it("converges combinational cycles (SR latch) and falls back cleanly for >32-bit signals", () => {
    const latchDesign = parseVerilog(`
      module sr_latch (input s, input r, output wire q, output wire qbar);
        nor g1 (q, r, qbar);
        nor g2 (qbar, s, q);
      endmodule
    `);
    const latchKernel = compileVerilogDesign(latchDesign);
    assert.strictEqual(latchKernel.isFallback, false);
    assert.strictEqual(latchKernel.hasCombCycle, true);

    const latchSteps: SimulationStepStimulus[] = [
      { inputs: { s: 1, r: 0 } }, // Set: q=1, qbar=0
      { inputs: { s: 0, r: 0 } }, // Hold: q=1, qbar=0
      { inputs: { s: 0, r: 1 } }, // Reset: q=0, qbar=1
      { inputs: { s: 0, r: 0 } }, // Hold: q=0, qbar=1
    ];
    assertSnapshotsEqual(
      new CompiledVerilogSimulator(latchDesign).run(latchSteps),
      new VerilogSimulator(latchDesign).run(latchSteps),
      "SRLatch",
    );

    // >32-bit design should gracefully fall back to VerilogSimulator
    const wideDesign = parseVerilog(`
      module wide64 (input [63:0] a, input [63:0] b, output wire [63:0] sum);
        assign sum = a + b;
      endmodule
    `);
    const wideSim = new CompiledVerilogSimulator(wideDesign);
    assert.strictEqual(wideSim.isFallback, true);
    const wideSteps: SimulationStepStimulus[] = [
      { inputs: { a: "0000000100000000000000000000000000000000000000000000000000000001", b: 2 } },
    ];
    assertSnapshotsEqual(wideSim.run(wideSteps), new VerilogSimulator(wideDesign).run(wideSteps), "Wide64Fallback");
  });
});

describe("32-Lane Bit-Parallel Verilog Simulator (simulateVerilogBatch32)", () => {
  it("evaluates 32 distinct combinational ALU vectors simultaneously and matches scalar simulation per lane", () => {
    const design = parseVerilog(`
      module alu8 (
        input [7:0] a,
        input [7:0] b,
        input [2:0] op,
        output reg [7:0] y,
        output wire lt_flag,
        output wire eq_flag
      );
        assign lt_flag = (a < b);
        assign eq_flag = (a == b);
        always @(*) begin
          case (op)
            3'd0: y = a + b;
            3'd1: y = a - b;
            3'd2: y = a & b;
            3'd3: y = a | b;
            3'd4: y = a ^ b;
            3'd5: y = a * b;
            3'd6: y = a << (b[2:0]);
            3'd7: y = a >> (b[2:0]);
            default: y = 8'd0;
          endcase
        end
      endmodule
    `);

    const laneStimuli: SimulationStepStimulus[][] = [];
    for (let lane = 0; lane < 32; lane++) {
      laneStimuli.push([
        { time: 1, inputs: { a: (lane * 11 + 3) & 0xff, b: (lane * 5 + 1) & 0xff, op: lane % 8 } },
        { time: 2, inputs: { a: (255 - lane * 7) & 0xff, b: (lane + 2) & 0xff, op: (lane + 3) % 8 } },
      ]);
    }

    const batch = simulateVerilogBatch32(design, laneStimuli);
    assert.strictEqual(batch.laneCount, 32);
    assert.strictEqual(batch.stepCount, 2);
    assert.ok(batch.bits instanceof Uint32Array);
    assert.strictEqual(batch.stepBitBuffers.length, 2);

    for (let lane = 0; lane < 32; lane++) {
      const scalar = new VerilogSimulator(design);
      const refTrace = scalar.run(laneStimuli[lane]!);
      assertSnapshotsEqual(batch.lanes[lane]!, refTrace, `Batch32 ALU lane ${lane}`);
      assert.strictEqual(batch.getLaneSignal(lane, "y", 1), refTrace[1]!.values["y"]);
    }
  });

  it("evaluates 32 independent sequential counter lanes in parallel with per-lane reset/enable divergence", () => {
    const design = parseVerilog(`
      module seq_acc (
        input clk,
        input rst,
        input en,
        input [7:0] step_inc,
        output reg [7:0] acc
      );
        initial acc = 8'd0;
        always @(posedge clk) begin
          if (rst)
            acc <= 8'd0;
          else if (en)
            acc <= acc + step_inc;
        end
      endmodule
    `);

    const laneStimuli: SimulationStepStimulus[][] = [];
    for (let lane = 0; lane < 32; lane++) {
      const seq: SimulationStepStimulus[] = [
        { inputs: { clk: 0, rst: 1, en: 0, step_inc: lane } },
        { inputs: { clk: 1, rst: 1, en: 0, step_inc: lane } },
      ];
      for (let cycle = 0; cycle < 6; cycle++) {
        const en = (lane + cycle) % 3 !== 0 ? 1 : 0;
        const rst = lane === 17 && cycle === 3 ? 1 : 0;
        seq.push({ inputs: { clk: 0, rst, en, step_inc: lane + 1 } });
        seq.push({ inputs: { clk: 1, rst, en, step_inc: lane + 1 } });
      }
      laneStimuli.push(seq);
    }

    const batch = simulateVerilogBatch32(design, laneStimuli);
    assert.strictEqual(batch.laneCount, 32);

    for (let lane = 0; lane < 32; lane++) {
      const scalar = new CompiledVerilogSimulator(design);
      const refTrace = scalar.run(laneStimuli[lane]!);
      assertSnapshotsEqual(batch.lanes[lane]!, refTrace, `Batch32 Seq lane ${lane}`);
      assert.strictEqual(batch.getLaneSignal(lane, "acc"), refTrace[refTrace.length - 1]!.values["acc"]);
    }
  });
});

describe("Mixed-Signal (AMS) Co-Simulation & Connect Modules", () => {
  it("D2AConnectModule converts 0/1/X/Z with linear slew and output resistance", () => {
    const d2a = new D2AConnectModule({ vLow: 0, vHigh: 1.8, tRise: 2e-9, tFall: 1e-9, rOut: 50 });

    const s0 = d2a.step(1e-9, "1");
    assert.ok(Math.abs(s0.voltage - 0.9) < 1e-9);
    assert.strictEqual(s0.resistance, 50);

    const s1 = d2a.step(1e-9, "1");
    assert.ok(Math.abs(s1.voltage - 1.8) < 1e-9);

    const sZ = d2a.step(1e-9, "Z");
    assert.strictEqual(sZ.resistance, Number.POSITIVE_INFINITY);
    assert.ok(Math.abs(sZ.voltage - 1.8) < 1e-9);

    const sFall = d2a.step(0.5e-9, "0");
    assert.ok(Math.abs(sFall.voltage - 0.9) < 1e-9);
    assert.strictEqual(sFall.resistance, 50);
  });

  it("A2DConnectModule exhibits Schmitt-trigger hysteresis across the (0.6V, 1.2V) deadband", () => {
    const a2d = new A2DConnectModule({ vThresholdHigh: 1.2, vThresholdLow: 0.6, vSupply: 1.8 });
    assert.strictEqual(a2d.sample(0.2), "0");
    assert.strictEqual(a2d.sample(0.9), "0"); // rising inside deadband stays 0
    assert.strictEqual(a2d.sample(1.19), "0");
    assert.strictEqual(a2d.sample(1.2), "1"); // crosses vThresholdHigh -> 1
    assert.strictEqual(a2d.sample(1.5), "1");
    assert.strictEqual(a2d.sample(0.9), "1"); // falling inside deadband stays 1
    assert.strictEqual(a2d.sample(0.61), "1");
    assert.strictEqual(a2d.sample(0.6), "0"); // crosses vThresholdLow -> 0
  });

  it("co-simulates Verilog clock/divider driving RC filter (1kOhm, 1nF) through D2A and reading back via A2D Schmitt trigger", () => {
    // Divide-by-2 toggle on posedge clk, plus combinational feedback mirror of A2D input
    const design = parseVerilog(`
      module clk_div_ams (
        input clk,
        input rst,
        input schmitt_fb,
        output reg div_out,
        output wire fb_echo
      );
        assign fb_echo = schmitt_fb;
        initial div_out = 1'b0;
        always @(posedge clk) begin
          if (rst)
            div_out <= 1'b0;
          else
            div_out <= ~div_out;
        end
      endmodule
    `);

    const digitalSim = new CompiledVerilogSimulator(design);
    const d2a = new D2AConnectModule({ vLow: 0, vHigh: 1.8, tRise: 1e-9, tFall: 1e-9, rOut: 50 });
    const a2d = new A2DConnectModule({ vThresholdHigh: 1.2, vThresholdLow: 0.6, vSupply: 1.8 });
    const rcBlock = createRcFilterAnalogBlock(1000, 1e-9); // tau = 1 us

    const dt = 10e-9; // 10 ns step
    const halfPeriod = 2.5e-6; // div_out stays high for 2.5 us, then low for 2.5 us

    // Drive clk so div_out rises at t = 20 ns, stays HIGH until t = 2.52 us, then falls LOW until t = 5.0 us
    const coSim = new MixedSignalCoSimulator({
      digitalSimulator: digitalSim,
      analogBlock: rcBlock,
      d2aConnections: [{ digitalSignal: "div_out", analogInput: "vin", module: d2a }],
      a2dConnections: [{ analogOutput: "vout", digitalInput: "schmitt_fb", module: a2d }],
      digitalStimulus(t) {
        if (t < 15e-9) {
          return { clk: 0, rst: 0 };
        }
        // Rising edge at t = 20ns sets div_out = 1; rising edge at t = 2.52us sets div_out = 0
        if (Math.abs(t - 20e-9) < 1e-12) return { clk: 1, rst: 0 };
        if (Math.abs(t - (20e-9 + 0.5 * halfPeriod)) < 1e-12) return { clk: 0, rst: 0 };
        if (Math.abs(t - (20e-9 + halfPeriod)) < 1e-12) return { clk: 1, rst: 0 };
        return undefined;
      },
    });

    const trace = coSim.run(0, 5.5e-6, dt);
    assert.ok(trace.times.length > 500);

    const vInTrace = trace.analog["vin"]!;
    const vOutTrace = trace.analog["vout"]!;
    const divTrace = trace.digital["div_out"]!;
    const fbTrace = trace.digital["fb_echo"]!;

    // At t = 20ns + 1us = 1.02us (one RC time constant after div_out rose to 1):
    // Vout should be close to 1.8 * (1 - exp(-1)) = 1.1378 V (slightly lower by ~0.5ns slew)
    const idxTau = Math.round(1.02e-6 / dt);
    const vAtTau = vOutTrace[idxTau]!;
    const expectedTau = 1.8 * (1 - Math.exp(-1));
    assert.ok(Math.abs(vAtTau - expectedTau) < 0.02, `Expected RC voltage at t=tau (~1.138V), got ${vAtTau}`);

    // At t = 1.02us, vOut < 1.2V so Schmitt trigger must still be "0"
    assert.strictEqual(divTrace[idxTau], "1");
    assert.strictEqual(fbTrace[idxTau], "0");

    // Once vOut >= 1.2V (around t ~ 1.12us), Schmitt trigger must switch to "1"
    const idxHigh = Math.round(1.5e-6 / dt);
    assert.ok(vOutTrace[idxHigh]! > 1.25);
    assert.strictEqual(fbTrace[idxHigh], "1");

    // After div_out drops to 0 at t = 2.52us:
    // While vOut is inside deadband (0.6V < vOut < 1.2V), fb_echo must stay "1" (hysteresis!)
    const idxDeadbandFall = trace.times.findIndex(
      (t, idx) => t > 2.6e-6 && vOutTrace[idx]! < 1.1 && vOutTrace[idx]! > 0.7,
    );
    assert.ok(idxDeadbandFall > 0, "Should visit falling deadband (0.7V..1.1V)");
    assert.strictEqual(fbTrace[idxDeadbandFall], "1", "Schmitt trigger must hold '1' inside falling deadband");

    // Once capacitor discharges below 0.6V, Schmitt trigger must return to "0"
    const idxLowAfterFall = trace.times.findIndex((t, idx) => t > 2.6e-6 && vOutTrace[idx]! < 0.55);
    assert.ok(idxLowAfterFall > 0, "Capacitor should discharge below 0.55V");
    assert.strictEqual(fbTrace[idxLowAfterFall], "0", "Schmitt trigger must switch back to '0' below 0.6V");
    assert.ok(vInTrace[idxLowAfterFall]! < 1e-6);
  });

  it("supports DAEBuilder analog blocks via createDaeAnalogBlock", () => {
    const builder = new DAEBuilder(undefined, "rc_dae");
    builder.addVariable("R", VarType.Real, Variability.Parameter, Causality.Local, 1000);
    builder.addVariable("C", VarType.Real, Variability.Parameter, Causality.Local, 1e-9);
    builder.addVariable("vin", VarType.Real, Variability.Continuous, Causality.Input, 0);
    builder.addVariable("vc", VarType.Real, Variability.Continuous, Causality.Output, 0);

    // der(vc) = (vin - vc) / (R * C)
    const derVc = builder.addDerExpr(builder.addNameExpr("vc"));
    const diff = builder.addBinaryExpr(BinOp.Sub, builder.addNameExpr("vin"), builder.addNameExpr("vc"));
    const rc = builder.addBinaryExpr(BinOp.Mul, builder.addNameExpr("R"), builder.addNameExpr("C"));
    const rhs = builder.addBinaryExpr(BinOp.Div, diff, rc);
    builder.addEquation(EqKind.Simple, derVc, rhs);

    const design = parseVerilog(`
      module step_drv (input en, output wire out_sig);
        assign out_sig = en;
      endmodule
    `);

    const coSim = new MixedSignalCoSimulator({
      digitalSimulator: new CompiledVerilogSimulator(design),
      analogBlock: createDaeAnalogBlock(builder, { method: "rk4", substeps: 4 }),
      d2aConnections: [
        {
          digitalSignal: "out_sig",
          analogInput: "vin",
          module: new D2AConnectModule({ vLow: 0, vHigh: 1.8, tRise: 0, tFall: 0 }),
        },
      ],
      digitalStimulus: () => ({ en: 1 }),
    });

    const trace = coSim.run(0, 1e-6, 10e-9);
    const vcFinal = trace.analog["vc"]![trace.analog["vc"]!.length - 1]!;
    const expected = 1.8 * (1 - Math.exp(-1));
    assert.ok(Math.abs(vcFinal - expected) < 1e-3, `Expected DAE RC vc(1us) ~ ${expected}, got ${vcFinal}`);
  });
});

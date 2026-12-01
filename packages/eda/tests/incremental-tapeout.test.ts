// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintGdsii } from "@modelscript/gdsii";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { QueryCancelledError, TapeoutIncrementalSession } from "../src/incremental/index.js";
import { CLEANROOM_DRC_RULES, runRtlToGdsiiTapeout } from "../src/pnr/index.js";
import { synthesizeVerilogToGateNetlist } from "../src/synth/index.js";
import { simulateGateNetlistWaveform } from "../src/waveform/index.js";

describe("Incremental Tapeout Compiler, Salsa DAG, Synthesis Operators & Sweep-Line DRC", () => {
  it("synthesizes relational (<, <=, >, >= signed/unsigned), shifts (<<, >>, >>>), and * with passing COI LEC", () => {
    const src = `
      module ops_unit(
        input [3:0] ua,
        input [3:0] ub,
        input signed [3:0] sa,
        input signed [3:0] sb,
        input sh,
        output wire u_lt,
        output wire s_lt,
        output wire s_ge,
        output wire [3:0] shl_y,
        output wire signed [3:0] sar_y,
        output wire [3:0] mul_y
      );
        // Intentionally out-of-order combinational assigns to verify topological SCC sorting
        assign mul_y = prod_low[3:0];
        wire [7:0] prod_low = ua * ub;

        assign u_lt = (ua < ub);
        assign s_lt = (sa < sb);
        assign s_ge = (sa >= sb);
        assign shl_y = (ua << sh);
        assign sar_y = (sa >>> sh);
      endmodule
    `;

    const res = synthesizeVerilogToGateNetlist(src, { topModule: "ops_unit" });
    try {
      assert.equal(res.diagnostics.filter((d) => d.severity === "error").length, 0, "Expected 0 synthesis errors");

      const tapeout = runRtlToGdsiiTapeout(src, { topModule: "ops_unit", verifyLec: true });
      assert.equal(tapeout.lec?.equivalent, true, `COI LEC failed: ${tapeout.lec?.summary}`);
      assert.equal(tapeout.drcDiagnostics.length, 0);

      // Simulate cycle 0: ua=3, ub=5, sa=-2 (4'b1110), sb=1 (4'b0001), sh=1
      // u_lt: 3<5 -> 1; s_lt: -2<1 -> 1; s_ge: -2>=1 -> 0; shl_y: 3<<1 -> 6 (0110); sar_y: -2>>>1 -> -1 (1111); mul_y: (3*5)&15 -> 15 (1111)
      const sim = simulateGateNetlistWaveform(res.netlist, {
        cycles: 1,
        resetCycles: 0,
        stimulus: {
          "ua[3]": "0",
          "ua[2]": "0",
          "ua[1]": "1",
          "ua[0]": "1",
          "ub[3]": "0",
          "ub[2]": "1",
          "ub[1]": "0",
          "ub[0]": "1",
          "sa[3]": "1",
          "sa[2]": "1",
          "sa[1]": "1",
          "sa[0]": "0",
          "sb[3]": "0",
          "sb[2]": "0",
          "sb[1]": "0",
          "sb[0]": "1",
          sh: "1",
        },
      });
      const val = (name: string) => sim.signals.find((s) => s.name === name)?.values[0];
      assert.equal(val("u_lt"), "1");
      assert.equal(val("s_lt"), "1");
      assert.equal(val("s_ge"), "0");
      assert.equal(`${val("shl_y[3]")}${val("shl_y[2]")}${val("shl_y[1]")}${val("shl_y[0]")}`, "0110");
      assert.equal(`${val("sar_y[3]")}${val("sar_y[2]")}${val("sar_y[1]")}${val("sar_y[0]")}`, "1111");
      assert.equal(`${val("mul_y[3]")}${val("mul_y[2]")}${val("mul_y[1]")}${val("mul_y[0]")}`, "1111");
    } finally {
      res.aig.dispose();
    }
  });

  it("emits non-crashing warning diagnostics for combinational cycles and unsupported constructs", () => {
    const src = `
      module warn_test(
        input [31:0] wide_a,
        input [31:0] wide_b,
        input sel,
        output wire [31:0] q,
        output wire loop_out
      );
        wire loop_a;
        wire loop_b;
        assign loop_a = ~loop_b;
        assign loop_b = loop_a & sel;
        assign loop_out = loop_a;
        assign q = wide_a / wide_b;
      endmodule
    `;
    const tapeout = runRtlToGdsiiTapeout(src, { topModule: "warn_test", verifyLec: false });
    assert.ok(
      tapeout.synthesisDiagnostics.some((d) => d.severity === "warning" && d.code === "SYNTH_COMB_CYCLE"),
      "Expected SYNTH_COMB_CYCLE warning",
    );
    assert.ok(
      tapeout.synthesisDiagnostics.some((d) => d.severity === "warning" && d.code === "SYNTH_UNSUPPORTED_OP"),
      "Expected SYNTH_UNSUPPORTED_OP warning for >16-bit division",
    );
    assert.ok(tapeout.gdsBytes.byteLength > 0);
  });

  it("detects spacing violations via O(N log N) sweep-line DRC while cleanroom designs report 0 errors", () => {
    const badLib = {
      version: 600,
      name: "DRC_TEST",
      units: { dbUnitInUserUnits: 1e-3, dbUnitInMeters: 1e-9 },
      structures: [
        {
          name: "TOP",
          elements: [
            {
              kind: "boundary" as const,
              layer: 5,
              datatype: 0,
              xy: [
                { x: 0, y: 0 },
                { x: 200, y: 0 },
                { x: 200, y: 200 },
                { x: 0, y: 200 },
                { x: 0, y: 0 },
              ],
            },
            {
              kind: "boundary" as const,
              layer: 5,
              datatype: 0,
              xy: [
                { x: 280, y: 0 },
                { x: 480, y: 0 },
                { x: 480, y: 200 },
                { x: 280, y: 200 },
                { x: 280, y: 0 },
              ],
            },
          ],
        },
      ],
    };
    const diags = lintGdsii(badLib, { drcRules: CLEANROOM_DRC_RULES });
    assert.ok(
      diags.some((d) => d.id === "GDS5002"),
      "Expected GDS5002 min-spacing violation at 80nm < 140nm",
    );
  });

  it("accelerates Arlet 6502 edits via Salsa backdating, STA-only recompute, warm-start ECO PnR, clean rebuild & cancellation", () => {
    const fixturesDir = resolve(process.cwd(), "../../apps/docs/scripts/fixtures/verilog-6502");
    const cpuSrc = readFileSync(resolve(fixturesDir, "cpu.v"), "utf8");
    const aluSrc = readFileSync(resolve(fixturesDir, "ALU.v"), "utf8");

    const session = new TapeoutIncrementalSession();
    try {
      // 1. Cold compile
      const cold = session.run({
        rtlSource: cpuSrc,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 10.0,
        verifyLec: true,
      });
      assert.equal(cold.stats.lastMode, "cold-pnr");
      assert.equal(cold.tapeout.lec?.equivalent, true);
      assert.equal(cold.tapeout.drcDiagnostics.length, 0);

      // 2. Identical re-run -> cache-hit
      const hit = session.run({
        rtlSource: cpuSrc,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 10.0,
        verifyLec: true,
      });
      assert.equal(hit.stats.lastMode, "cache-hit");
      assert.ok(hit.stats.elapsedMs < 20, `Expected cache-hit <20ms, got ${hit.stats.elapsedMs.toFixed(1)}ms`);

      // 3. Comment/whitespace edit -> Salsa backdate
      const commentEditedCpu = `// Live user comment edit\n${cpuSrc}\n// trailing comment\n`;
      const backdated = session.run({
        rtlSource: commentEditedCpu,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 10.0,
        verifyLec: true,
      });
      assert.equal(backdated.stats.lastMode, "backdated");
      assert.ok(backdated.stats.salsaBackdateHits > 0, "Expected Salsa backdate hits > 0");
      assert.ok(
        backdated.stats.elapsedMs < 150,
        `Expected backdated edit <150ms, got ${backdated.stats.elapsedMs.toFixed(1)}ms`,
      );

      // 4. Clock period change -> sta-only recompute
      const staOnly = session.run({
        rtlSource: commentEditedCpu,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 5.0,
        verifyLec: true,
      });
      assert.equal(staOnly.stats.lastMode, "sta-only");
      assert.ok(
        staOnly.stats.elapsedMs < 400,
        `Expected sta-only recompute <400ms, got ${staOnly.stats.elapsedMs.toFixed(1)}ms`,
      );

      // 5. Small functional logic edit inside cpu.v -> warm-start ECO PnR
      const ecoEditedCpu = commentEditedCpu.replace("default: DO = regfile;", "default: DO = ~regfile;");
      assert.notEqual(ecoEditedCpu, commentEditedCpu);
      const eco = session.run({
        rtlSource: ecoEditedCpu,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 5.0,
        verifyLec: true,
      });
      assert.equal(eco.stats.lastMode, "eco-pnr");
      assert.equal(eco.tapeout.lec?.equivalent, true);
      assert.equal(eco.tapeout.drcDiagnostics.length, 0);
      const ecoBudgetMs = process.env["CI"] ? 3000 : 1500;
      assert.ok(
        eco.stats.elapsedMs < ecoBudgetMs,
        `Expected ECO edit <${ecoBudgetMs}ms, got ${eco.stats.elapsedMs.toFixed(1)}ms`,
      );

      // 6. Clean rebuild override -> cold-pnr
      const clean = session.run({
        rtlSource: ecoEditedCpu,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 5.0,
        verifyLec: true,
        forceColdRebuild: true,
      });
      assert.equal(clean.stats.lastMode, "cold-pnr");

      // 7. Cooperative cancellation throws QueryCancelledError and leaves session healthy
      session.setCancellationChecker(() => true);
      assert.throws(
        () =>
          session.run({
            rtlSource: cpuSrc,
            language: "verilog",
            topModule: "cpu",
            extraSources: [aluSrc],
            clockPeriodNs: 10.0,
            verifyLec: false,
          }),
        (err) => err instanceof QueryCancelledError,
      );
      session.setCancellationChecker(null);
      const recovered = session.run({
        rtlSource: cpuSrc,
        language: "verilog",
        topModule: "cpu",
        extraSources: [aluSrc],
        clockPeriodNs: 10.0,
        verifyLec: false,
      });
      assert.equal(recovered.tapeout.moduleName, "cpu");
    } finally {
      session.dispose();
    }
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { runLibreLaneBackend } from "../src/backends/index.js";
import { verifySynthesisEquivalence } from "../src/formal/index.js";
import { exportSpef, parseSpef } from "../src/formats/index.js";
import { extractTapeout3dCadWithOverlays, runRtlToGdsiiTapeout } from "../src/pnr/index.js";
import { runElectroThermalDieAnalysis } from "../src/signoff/index.js";
import { runAffineSetBasedSta } from "../src/sta/index.js";
import { synthesizeVerilogToGateNetlist } from "../src/synth/index.js";
import { evaluateWaveformStl, parseStlFormulaText, simulateGateNetlistWaveform } from "../src/waveform/index.js";

const SUBMODULE_HA = `
module half_adder(input a, input b, output sum, output carry);
  assign sum = a ^ b;
  assign carry = a & b;
endmodule
`;

const SUBMODULE_REG_BIT = `
module dff_en(input clk, input rst, input d, output reg q);
  always @(posedge clk) begin
    if (rst) q <= 1'b0;
    else q <= d;
  end
endmodule
`;

const TOP_HIER_SYSTEM = `
module hier_full_adder_reg(input clk, input rst, input x, input y, input cin, output s_reg, output cout);
  wire s0, c0, c1, sum_comb;
  half_adder u_ha0(.a(x), .b(y), .sum(s0), .carry(c0));
  half_adder u_ha1(.a(s0), .b(cin), .sum(sum_comb), .carry(c1));
  assign cout = c0 | c1;
  dff_en u_reg(.clk(clk), .rst(rst), .d(sum_comb), .q(s_reg));
endmodule
`;

describe("EDA v2 Enhancements: Hierarchical Synthesis, Vertex Thermal Colormap, Interactive STL, Docker LibreLane", () => {
  it("synthesizes multi-file hierarchical Verilog (combinational + sequential submodules) with passing SAT LEC", () => {
    const synth = synthesizeVerilogToGateNetlist(TOP_HIER_SYSTEM, {
      extraSources: [SUBMODULE_HA, SUBMODULE_REG_BIT],
      topModule: "hier_full_adder_reg",
    });
    assert.equal(synth.netlist.moduleName, "hier_full_adder_reg");
    assert.ok(synth.netlist.gateCount >= 4);
    assert.ok(synth.netlist.cells.some((c) => c.cellType === "DFF_X1" || c.cellType === "DFFR_X1"));

    const lec = verifySynthesisEquivalence(synth.aig, synth.netlist);
    assert.equal(lec.equivalent, true);

    const tapeout = runRtlToGdsiiTapeout(TOP_HIER_SYSTEM, {
      extraSources: [SUBMODULE_HA, SUBMODULE_REG_BIT],
    });
    assert.equal(tapeout.moduleName, "hier_full_adder_reg");
    assert.equal(tapeout.lec?.equivalent, true);
  });

  it("emits smooth per-vertex RGB thermal colormap arrays on Overlay_Thermal_Heatmap", () => {
    const tapeout = runRtlToGdsiiTapeout(TOP_HIER_SYSTEM, {
      extraSources: [SUBMODULE_HA, SUBMODULE_REG_BIT],
    });
    const spef = parseSpef(exportSpef(tapeout.routing, tapeout.placement));
    const sta = runAffineSetBasedSta(tapeout.netlist, { spef, clockPeriodNs: 5.0 });
    const thermal = runElectroThermalDieAnalysis(tapeout.placement, { clockFreqMHz: 350, gridNx: 8, gridNy: 8 });

    const comps = extractTapeout3dCadWithOverlays(tapeout, sta, thermal);
    const therm = comps.find((c) => c.name === "Overlay_Thermal_Heatmap");
    assert.ok(therm);
    assert.ok(therm.proceduralMesh.vertexColors);
    assert.equal(therm.proceduralMesh.vertexColors.length, therm.proceduralMesh.vertices.length);

    // Verify gradient contains variation across tiles
    const reds: number[] = [];
    for (let i = 0; i < therm.proceduralMesh.vertexColors.length; i += 3) {
      reds.push(therm.proceduralMesh.vertexColors[i]!);
    }
    const minR = Math.min(...reds);
    const maxR = Math.max(...reds);
    assert.ok(maxR > minR, "expected distinct cool vs hot vertex colors across thermal grid");
  });

  it("drives gate simulation with user stimulus bit vectors and evaluates parsed STL formulas", () => {
    const synth = synthesizeVerilogToGateNetlist(SUBMODULE_HA);
    const wf = simulateGateNetlistWaveform(synth.netlist, {
      cycles: 6,
      clockPeriodNs: 10,
      resetCycles: 0,
      stimulus: { a: "0110", b: "1010" },
    });
    const sigA = wf.signals.find((s) => s.name === "a");
    assert.ok(sigA);
    // Cycle 0 (steps 0,1) -> '0', Cycle 1 (steps 2,3) -> '1', Cycle 2 (steps 4,5) -> '1', Cycle 3 -> '0'
    assert.equal(sigA.values[0], "0");
    assert.equal(sigA.values[2], "1");
    assert.equal(sigA.values[4], "1");
    assert.equal(sigA.values[6], "0");

    const safeStl = parseStlFormulaText("always [0, 50] (sum >= 0)", 50);
    const res = evaluateWaveformStl(wf, safeStl);
    assert.equal(res.isSatisfied, true);
    assert.ok(res.robustness >= 0);

    assert.throws(() => parseStlFormulaText("invalid stl syntax"), /Unsupported STL syntax/);
  });

  it("stages portable run_librelane.sh script with Docker fallback and handles absent binaries cleanly", () => {
    const tmpDir = path.resolve(import.meta.dirname, ".tmp-librelane-v2");
    try {
      const res = runLibreLaneBackend({
        designName: "hier_full_adder_reg",
        verilogFiles: ["top.v"],
        verilogSources: { "top.v": `${SUBMODULE_HA}\n${TOP_HIER_SYSTEM}` },
        outputDir: tmpDir,
        pdk: "ihp-sg13g2",
        execute: false,
      });
      assert.equal(res.status, "config-only");
      assert.equal(res.executionMode, "none");
      assert.ok(res.scriptPath && fs.existsSync(res.scriptPath));
      const scriptBody = fs.readFileSync(res.scriptPath, "utf-8");
      assert.ok(scriptBody.includes("librelane --pdk ihp-sg13g2"));
      assert.ok(scriptBody.includes("docker run --rm"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

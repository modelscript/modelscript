// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generateLibreLaneConfig } from "../src/backends/index.js";
import { exportSpef, parseSpef } from "../src/formats/index.js";
import { extractTapeoutCameraTour, runRtlToGdsiiTapeout } from "../src/pnr/index.js";
import {
  certifyTapeoutManifest,
  runElectroThermalDieAnalysis,
  runSignoffDrcDeck,
  runSiliconYieldAnalysis,
  verifyGdsiiLvs,
} from "../src/signoff/index.js";
import { runAffineSetBasedSta } from "../src/sta/index.js";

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
  wire [3:0] comb = (op == 2'b00) ? sum : (a ^ b);
  assign eq = (a == b);
  always @(posedge clk) begin
    if (rst) y <= 4'b0000;
    else y <= comb;
  end
endmodule
`;

describe("@modelscript/eda Phase 4: VF2 LVS, Signoff DRC, Yield UQ, Electro-Thermal, ProofManifest & LibreLane", () => {
  it("proves Layout-vs-Schematic (LVS) equivalence via VF2 isomorphism and catches cell swaps", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: true });
    const lvsOk = verifyGdsiiLvs(tapeout.netlist, tapeout.placement);
    assert.equal(lvsOk.equivalent, true, lvsOk.summary);
    assert.equal(lvsOk.matchedCells, tapeout.netlist.gateCount);

    // Mutate one cell type in placement and verify LVS catches it
    const badPlacement = {
      ...tapeout.placement,
      cells: tapeout.placement.cells.map((c, idx) =>
        idx === 0 ? { ...c, macro: { ...c.macro, name: "CORRUPT_CELL" } } : c,
      ),
    };
    const lvsBad = verifyGdsiiLvs(tapeout.netlist, badPlacement);
    assert.equal(lvsBad.equivalent, false);
  });

  it("runs signoff DRC deck with metal density and antenna checks", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const drc = runSignoffDrcDeck(tapeout.library);
    assert.equal(drc.clean, true);
    assert.equal(drc.errorCount, 0);
    assert.ok((drc.densityByLayer[5] ?? 0) > 0);
    assert.ok((drc.densityByLayer[7] ?? 0) > 0);
  });

  it("estimates Silicon Timing Yield (FORM + Quasi-Monte Carlo) and Sobol sensitivities", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const yieldRes = runSiliconYieldAnalysis(tapeout.netlist, { clockPeriodNs: 5.0, samples: 128 });

    assert.ok(yieldRes.estimatedYieldPct > 99.0, `Expected high yield at 5ns, got ${yieldRes.estimatedYieldPct}%`);
    assert.ok(yieldRes.betaSigma > 3.0);
    const sobolSum =
      yieldRes.sobolIndices.process +
      yieldRes.sobolIndices.voltage +
      yieldRes.sobolIndices.temperature +
      yieldRes.sobolIndices.ocv;
    assert.ok(Math.abs(sobolSum - 1.0) < 0.02, `Sobol sum=${sobolSum}`);
  });

  it("solves 2D Electro-Thermal temperature and IR-drop fields across the die", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const thermal = runElectroThermalDieAnalysis(tapeout.placement, {
      ambientTempC: 25,
      clockFreqMHz: 250,
    });

    assert.ok(thermal.totalPowerMw > 0);
    assert.ok(thermal.maxTempC >= thermal.avgTempC);
    assert.ok(thermal.avgTempC >= thermal.ambientTempC);
    assert.ok(thermal.maxIrDropMv >= 0);
    assert.equal(thermal.tempGridC.length, thermal.gridNx * thermal.gridNy);
  });

  it("issues a certified DigitalThreadProofManifest and generates LibreLane PDK bundle", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: true });
    const spef = parseSpef(exportSpef(tapeout.routing, tapeout.placement));
    const sta = runAffineSetBasedSta(tapeout.netlist, { spef, clockPeriodNs: 5.0 });
    const lvs = verifyGdsiiLvs(tapeout.netlist, tapeout.placement);
    const drc = runSignoffDrcDeck(tapeout.library);
    const yieldRes = runSiliconYieldAnalysis(tapeout.netlist, { clockPeriodNs: 5.0 });
    const thermal = runElectroThermalDieAnalysis(tapeout.placement, { clockFreqMHz: 200 });

    const manifest = certifyTapeoutManifest({
      rtlSource: ALU4_VERILOG,
      tapeout,
      sta,
      lvs,
      drc,
      yieldResult: yieldRes,
      thermalResult: thermal,
    });

    assert.equal(manifest.isCertifiedCompliant, true);
    assert.ok(manifest.compositeRootHash.length === 64);
    assert.ok(manifest.items.length >= 6);

    const bundle = generateLibreLaneConfig({
      designName: "alu4_reg",
      verilogFiles: ["alu4_reg.v"],
      pdk: "sky130A",
      clockPeriodNs: 5.0,
    });
    assert.equal(bundle.pdk, "sky130A");
    assert.ok(bundle.configJson.includes('"DESIGN_NAME": "alu4_reg"'));
    assert.ok(bundle.sdcText.includes("create_clock"));
    assert.equal(bundle.cliCommand, "librelane --pdk sky130A config.json");
  });

  it("extracts a structure-driven tapeout camera flythrough with STA critical path and thermal hotspot stops", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const spef = parseSpef(exportSpef(tapeout.routing, tapeout.placement));
    const sta = runAffineSetBasedSta(tapeout.netlist, { spef, clockPeriodNs: 5.0 });
    const thermal = runElectroThermalDieAnalysis(tapeout.placement, { clockFreqMHz: 200 });

    const tour = extractTapeoutCameraTour(tapeout, sta, thermal);
    assert.ok(tour);
    assert.equal(tour.sourceFormat, "eda-tapeout");
    assert.ok(tour.stops.some((s) => s.id === "tapeout-critical-path"));
    assert.ok(tour.stops.some((s) => s.id === "tapeout-thermal-hotspot"));
    for (const stop of tour.stops) {
      for (const coord of [...stop.position, ...stop.target]) {
        assert.ok(Number.isFinite(coord), `Non-finite tapeout tour coord in ${stop.id}`);
      }
    }
  });
});

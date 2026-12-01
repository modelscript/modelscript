// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseVerilog } from "@modelscript/verilog";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractTapeout3dSceneWithOverlays,
  placeGateNetlist,
  routePlacedDesign,
  runRtlToGdsiiTapeout,
} from "../src/pnr/index.js";
import { runElectroThermalDieAnalysis } from "../src/signoff/electro-thermal.js";
import { runAffineSetBasedSta } from "../src/sta/affine-sta.js";
import { synthesizeVerilogToGateNetlist } from "../src/synth/synthesize.js";
import { simulateGateNetlistWaveform } from "../src/waveform/index.js";

describe("Verilog 6502 Synthesis Fidelity (casex, 2D register arrays & full PnR)", () => {
  it("lowers casex wildcard bitmasks accurately", () => {
    const src = `
      module casex_dec(input [3:0] ir, output reg [1:0] hit);
        always @* begin
          casex (ir)
            4'b1?0?: hit = 2'b01;
            4'b01??: hit = 2'b10;
            default: hit = 2'b00;
          endcase
        end
      endmodule
    `;
    const { netlist } = synthesizeVerilogToGateNetlist(src, { topModule: "casex_dec" });
    const sim = simulateGateNetlistWaveform(netlist, {
      cycles: 4,
      resetCycles: 0,
      stimulus: {
        "ir[3]": "1100",
        "ir[2]": "0110",
        "ir[1]": "0010",
        "ir[0]": "0101",
      },
    });
    const h1 = sim.signals.find((s) => s.name === "hit[1]")?.values ?? [];
    const h0 = sim.signals.find((s) => s.name === "hit[0]")?.values ?? [];
    // Cycle 0: 1000->01, Cycle 1: 1101->01, Cycle 2: 0110->10, Cycle 3: 0001->00
    assert.deepEqual(
      [0, 2, 4, 6].map((idx) => `${h1[idx]}${h0[idx]}`),
      ["01", "01", "10", "00"],
    );
  });

  it("lowers small 2D unpacked register arrays with dynamic index read/write", () => {
    const src = `
      module regfile4(
        input clk,
        input we,
        input [1:0] sel,
        input [7:0] din,
        output [7:0] dout
      );
        reg [7:0] AXYS[3:0];
        always @(posedge clk) begin
          if (we) AXYS[sel] <= din;
        end
        assign dout = AXYS[sel];
      endmodule
    `;
    const { netlist } = synthesizeVerilogToGateNetlist(src, { topModule: "regfile4" });
    const dffs = netlist.cells.filter((c) => c.cellType === "DFF_X1" || c.cellType === "DFFR_X1");
    assert.equal(dffs.length, 32, "4x 8-bit registers should synthesize to 32 flip-flops");
    assert.ok(netlist.outputs.includes("dout[7]") && netlist.outputs.includes("dout[0]"));
  });

  it("synthesizes, places, routes, and extracts 3D GDSII + tour for Arlet 6502 (cpu.v + ALU.v)", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const fixturesDir = resolve(here, "../../../apps/docs/scripts/fixtures/verilog-6502");
    const cpuSrc = readFileSync(resolve(fixturesDir, "cpu.v"), "utf8");
    const aluSrc = readFileSync(resolve(fixturesDir, "ALU.v"), "utf8");

    assert.equal(parseVerilog(cpuSrc).syntaxErrors.length, 0);
    assert.equal(parseVerilog(aluSrc).syntaxErrors.length, 0);

    const t0 = performance.now();
    const tapeout = runRtlToGdsiiTapeout(cpuSrc, {
      language: "verilog",
      topModule: "cpu",
      extraSources: [aluSrc],
      verifyLec: true,
      renderPng: false,
    });
    const tTapeout = performance.now();
    const sta = runAffineSetBasedSta(tapeout.netlist, { clockPeriodNs: 10.0 });
    const tSta = performance.now();
    const thermal = runElectroThermalDieAnalysis(tapeout.placement, {
      clockFreqMHz: Math.min(800, Math.max(50, sta.maxFreqMHz)),
    });
    const tThermal = performance.now();
    const { components, tour } = extractTapeout3dSceneWithOverlays(tapeout, sta, thermal);
    const totalMs = performance.now() - t0;
    console.log(
      `[6502] cells=${tapeout.netlist.cells.length} wires=${tapeout.routing.wires.length} fallbackNets=${tapeout.routing.fallbackNetCount} lec=${tapeout.lec?.equivalent} tapeout=${(tTapeout - t0).toFixed(0)}ms sta=${(tSta - tTapeout).toFixed(0)}ms thermal=${(tThermal - tSta).toFixed(0)}ms 3d=${(performance.now() - tThermal).toFixed(0)}ms total=${totalMs.toFixed(0)}ms`,
    );

    assert.equal(tapeout.moduleName, "cpu");
    assert.ok(tapeout.netlist.cells.length > 1000, `Expected >1000 cells, got ${tapeout.netlist.cells.length}`);
    assert.equal(tapeout.lec?.equivalent, true, `Expected 6502 COI SAT LEC equivalence: ${tapeout.lec?.summary}`);
    assert.equal(tapeout.drcDiagnostics.length, 0, "Expected 0 cleanroom GDSII DRC errors");
    assert.equal(tapeout.routing.fallbackNetCount, 0, "Expected 0 fallback nets across Arlet 6502");
    assert.ok(components.length >= 10, `Expected >=10 3D layer components, got ${components.length}`);
    assert.ok(tour && tour.stops.length >= 5, "Expected multi-stop 3D camera tour");
    assert.ok(
      tour.stops.some((s) => s.label.toLowerCase().includes("alu")),
      `Expected ALU submodule stop in camera tour, got: ${tour.stops.map((s) => s.label).join(", ")}`,
    );
    assert.ok(
      tour.stops.some((s) => s.label.toLowerCase().includes("pla")),
      `Expected Decode PLA ROM stop in camera tour, got: ${tour.stops.map((s) => s.label).join(", ")}`,
    );
    const totalBudgetMs = process.env["CI"] ? 6000 : 3500;
    assert.ok(
      totalMs < totalBudgetMs,
      `Expected 6502 tapeout + LEC + DRC + 3D under ${totalBudgetMs}ms, took ${totalMs.toFixed(1)}ms`,
    );

    // Verify classic microprocessor floorplan structure: top PLA_ROM, separated control/datapath/ALU zones,
    // monotonic bit-slice alignment, bus-grouped IO ring, and classic low-M4 profile
    const plaCells = tapeout.placement.cells.filter((c) => c.cellType === "PLA_ROM");
    assert.equal(plaCells.length, 1, "Expected 1 inferred Decode PLA_ROM macro for 6502 IR decoder");
    const pla = plaCells[0]!;
    assert.ok(
      pla.yDb > tapeout.placement.coreY0Db + tapeout.placement.coreHeightDb * 0.7,
      `Expected PLA_ROM anchored in North band, got yDb=${pla.yDb}`,
    );

    const netCellById = new Map(tapeout.netlist.cells.map((c) => [c.id, c]));
    const meanCoord = (group: string) => {
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (const pc of tapeout.placement.cells) {
        if (netCellById.get(pc.id)?.regionGroup === group) {
          sx += pc.xDb + pc.macro.widthDb * 0.5;
          sy += pc.yDb + pc.macro.heightDb * 0.5;
          n++;
        }
      }
      return { x: sx / Math.max(1, n), y: sy / Math.max(1, n), n };
    };
    const ctrl = meanCoord("control");
    const dp = meanCoord("datapath");
    const alu = meanCoord("alu");
    assert.ok(ctrl.n > 100 && dp.n > 500 && alu.n > 100);
    assert.ok(ctrl.y > dp.y + 30000, `Expected control above datapath (ctrl.y=${ctrl.y}, dp.y=${dp.y})`);
    assert.ok(alu.x > dp.x + 40000, `Expected ALU east of datapath (alu.x=${alu.x}, dp.x=${dp.x})`);

    const sliceMeanX = (bit: number) => {
      let sx = 0;
      let n = 0;
      for (const pc of tapeout.placement.cells) {
        const nc = netCellById.get(pc.id);
        if (nc?.regionGroup === "datapath" && nc.bitSlice === bit) {
          sx += pc.xDb;
          n++;
        }
      }
      return sx / Math.max(1, n);
    };
    assert.ok(sliceMeanX(7) > sliceMeanX(0) + 30000, "Expected monotonic left-to-right datapath bit-slice alignment");

    const classic = runRtlToGdsiiTapeout(cpuSrc, {
      language: "verilog",
      topModule: "cpu",
      extraSources: [aluSrc],
      verifyLec: false,
      techProfile: "classic",
    });
    assert.equal(classic.drcDiagnostics.length, 0, "Expected 0 DRC errors in classic profile");
    assert.equal(classic.routing.fallbackNetCount, 0, "Expected 0 fallback nets in classic profile");
    const m4Modern = tapeout.routing.wires.filter((w) => w.layer === 11).length;
    const m4Classic = classic.routing.wires.filter((w) => w.layer === 11).length;
    assert.ok(m4Classic < m4Modern, `Expected classic profile to reduce M4 wires (${m4Classic} < ${m4Modern})`);
  });

  it("settles multi-stage reverse-ordered combinational cones and async DFFR reset accurately in simulateGateNetlistWaveform", () => {
    // 6-stage chain emitted in reverse topological order plus async-reset DFFR_X1
    const wf = simulateGateNetlistWaveform(
      {
        moduleName: "deep_chain",
        inputs: ["clk", "rst", "a"],
        outputs: ["y"],
        clockNet: "clk",
        resetNet: "rst",
        gateCount: 7,
        cellAreaUm2: 10,
        logicDepth: 6,
        nets: ["clk", "rst", "a", "w1", "w2", "w3", "w4", "w5", "q", "y"],
        cells: [
          { id: "c6", cellType: "BUF_X1", inputs: { A: "w5" }, outputs: { Y: "y" } },
          { id: "c5", cellType: "INV_X1", inputs: { A: "w4" }, outputs: { Y: "w5" } },
          { id: "c4", cellType: "INV_X1", inputs: { A: "w3" }, outputs: { Y: "w4" } },
          { id: "c3", cellType: "INV_X1", inputs: { A: "w2" }, outputs: { Y: "w3" } },
          { id: "c2", cellType: "INV_X1", inputs: { A: "w1" }, outputs: { Y: "w2" } },
          { id: "c1", cellType: "INV_X1", inputs: { A: "q" }, outputs: { Y: "w1" } },
          { id: "dff", cellType: "DFFR_X1", inputs: { D: "a", CLK: "clk", RST: "rst" }, outputs: { Q: "q" } },
        ],
      },
      {
        cycles: 4,
        resetCycles: 0,
        stimulus: { a: "1101", rst: "0010" },
      },
    );
    const ySig = wf.signals.find((s) => s.name === "y")?.values ?? [];
    const qSig = wf.signals.find((s) => s.name === "q")?.values ?? [];
    // Cycle 0 (clk=0, q=0): odd number of inversions (5 INVs + BUF) => y="1"
    // Cycle 1 (clk=1 at step1 latched a=1 => q=1, next half-step2 clk=0): q="1", y="0"
    // Cycle 2 (rst=1 at step4 even before posedge clk): async DFFR clears q="0", y="1" immediately
    assert.equal(ySig[0], "1", "Expected 6-stage reverse-ordered cone to settle in cycle 0");
    assert.equal(qSig[2], "1", "Expected DFFR to latch a=1 from cycle 0 posedge");
    assert.equal(ySig[2], "0", "Expected 6-stage reverse-ordered cone to reflect q=1 cleanly");
    assert.equal(qSig[4], "0", "Expected async RST=1 to clear DFFR immediately at step 4 (clk=0)");
    assert.equal(ySig[4], "1", "Expected y to follow async reset immediately at step 4");
  });

  it("handles combinational-derived async resets on DFFR_X1 and maintains WASM/TS 3D PathFinder router parity", () => {
    const wf = simulateGateNetlistWaveform(
      {
        moduleName: "comb_async_rst",
        inputs: ["clk", "ext_rst", "sw_rst", "d"],
        outputs: ["q"],
        clockNet: "clk",
        gateCount: 2,
        cellAreaUm2: 4,
        logicDepth: 1,
        nets: ["clk", "ext_rst", "sw_rst", "d", "rst_int", "q"],
        cells: [
          { id: "or0", cellType: "OR2_X1", inputs: { A: "ext_rst", B: "sw_rst" }, outputs: { Y: "rst_int" } },
          { id: "dff0", cellType: "DFFR_X1", inputs: { D: "d", CLK: "clk", RST: "rst_int" }, outputs: { Q: "q" } },
        ],
      },
      {
        cycles: 3,
        resetCycles: 0,
        stimulus: { d: "111", ext_rst: "000", sw_rst: "001" },
      },
    );
    const qSig = wf.signals.find((s) => s.name === "q")?.values ?? [];
    assert.equal(qSig[2], "1", "Expected DFFR to latch d=1 in cycle 1");
    assert.equal(qSig[4], "0", "Expected combinational rst_int = ext_rst | sw_rst to clear DFFR immediately at step 4");

    const { netlist } = synthesizeVerilogToGateNetlist(
      `module r_par(input clk, input [3:0] a, input [3:0] b, output reg [3:0] y);
         always @(posedge clk) y <= (a + b) ^ (a & b);
       endmodule`,
      { topModule: "r_par" },
    );
    const placed = placeGateNetlist(netlist);
    const tsRoute = routePlacedDesign(placed, { maxRipupIterations: 0, useWasm: false });
    const wasmRoute = routePlacedDesign(placed, { maxRipupIterations: 0, useWasm: true });
    assert.equal(wasmRoute.fallbackNetCount, tsRoute.fallbackNetCount);
    assert.equal(wasmRoute.shortCount, tsRoute.shortCount);
    assert.ok(Math.abs(wasmRoute.wires.length - tsRoute.wires.length) <= 4);
    assert.ok(Math.abs(wasmRoute.viaCount - tsRoute.viaCount) <= 4);
    assert.ok(
      Math.abs(wasmRoute.totalWirelengthUm - tsRoute.totalWirelengthUm) / Math.max(1, tsRoute.totalWirelengthUm) < 0.02,
    );

    const wasmNegotiated = routePlacedDesign(placed, { useWasm: true });
    assert.equal(wasmNegotiated.fallbackNetCount, 0);
    assert.equal(wasmNegotiated.shortCount, 0);
  });
});

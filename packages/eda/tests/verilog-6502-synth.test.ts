// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseVerilog } from "@modelscript/verilog";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_CLEANROOM_LIBERTY } from "../src/formats/liberty.js";
import {
  MemoryPdkProvider,
  SKY130A_MANIFEST,
  SKY130A_STDCELL_MAP,
  decodeMspdkContainer,
  encodeMsgdsArchive,
  encodeMslef,
  encodeMslibArchive,
  runRtlToGdsiiTapeoutWithPdk,
  type PdkFootprintCell,
} from "../src/pdk/index.js";
import {
  CLEANROOM_STDCELLS,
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
    const totalBudgetMs = process.env["CI"] ? 15000 : 3500;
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
    const alu = meanCoord("sub:alu");
    assert.ok(
      ctrl.n > 100 && dp.n > 500 && alu.n > 50,
      `Expected populated groups (ctrl=${ctrl.n}, dp=${dp.n}, sub:alu=${alu.n})`,
    );
    assert.ok(ctrl.y > dp.y + 30000, `Expected control above datapath (ctrl.y=${ctrl.y}, dp.y=${dp.y})`);
    assert.ok(alu.x > dp.x + 40000, `Expected submodule east of datapath (alu.x=${alu.x}, dp.x=${dp.x})`);

    const sliceMeanY = (bit: number) => {
      let sy = 0;
      let n = 0;
      for (const pc of tapeout.placement.cells) {
        const nc = netCellById.get(pc.id);
        if (nc?.regionGroup === "datapath" && nc.bitSlice === bit) {
          sy += pc.yDb;
          n++;
        }
      }
      return sy / Math.max(1, n);
    };
    assert.ok(
      sliceMeanY(0) > sliceMeanY(7) + 25000,
      `Expected top-to-bottom horizontal datapath bit-slice stripes (b0=${sliceMeanY(0)}, b7=${sliceMeanY(7)})`,
    );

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
    assert.ok(
      (tapeout.placement.routingChannels?.length ?? 0) >= 3,
      "Expected >=3 inter-region whitespace routing channels",
    );

    const vintage = runRtlToGdsiiTapeout(cpuSrc, {
      language: "verilog",
      topModule: "cpu",
      extraSources: [aluSrc],
      verifyLec: false,
      techProfile: "vintage-nmos",
      renderPng: true,
      dieImageSize: 256,
    });
    assert.equal(vintage.drcDiagnostics.length, 0, "Expected 0 DRC errors in vintage-nmos profile");
    assert.equal(vintage.routing.fallbackNetCount, 0, "Expected 0 fallback nets in vintage-nmos profile");
    assert.ok((vintage.diePng?.length ?? 0) > 1000, "Expected vintage-nmos die-shot PNG bytes");

    // Verify 3D interconnect & via vertical connectivity down to transistor layers
    const layerYRange = (comps: typeof components, name: string) => {
      const comp = comps.find((c) => c.name === name);
      assert.ok(comp, `Expected 3D component ${name}`);
      assert.ok(comp.proceduralMesh.indices.length > 0, `Expected non-empty mesh for ${name}`);
      const verts = comp.proceduralMesh.vertices;
      let yMin = Infinity;
      let yMax = -Infinity;
      for (let i = 1; i < verts.length; i += 3) {
        const y = verts[i]!;
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
      }
      return { yMin, yMax, thickness: yMax - yMin };
    };

    for (const lname of [
      "L2_ACTIVE",
      "L3_POLY",
      "L4_CONTACT",
      "L5_METAL1",
      "L6_VIA1",
      "L7_METAL2",
      "L8_VIA2",
      "L9_METAL3",
    ]) {
      layerYRange(components, lname);
    }

    const m1Y = layerYRange(components, "L5_METAL1");
    const v1Y = layerYRange(components, "L6_VIA1");
    const m2Y = layerYRange(components, "L7_METAL2");
    const v2Y = layerYRange(components, "L8_VIA2");
    const m3Y = layerYRange(components, "L9_METAL3");
    assert.ok(Math.abs(v1Y.yMin - m1Y.yMax) < 1e-4, `Expected VIA1 bottom (${v1Y.yMin}) to meet M1 top (${m1Y.yMax})`);
    assert.ok(Math.abs(v1Y.yMax - m2Y.yMin) < 1e-4, `Expected VIA1 top (${v1Y.yMax}) to meet M2 bottom (${m2Y.yMin})`);
    assert.ok(Math.abs(v2Y.yMin - m2Y.yMax) < 1e-4, `Expected VIA2 bottom (${v2Y.yMin}) to meet M2 top (${m2Y.yMax})`);
    assert.ok(Math.abs(v2Y.yMax - m3Y.yMin) < 1e-4, `Expected VIA2 top (${v2Y.yMax}) to meet M3 bottom (${m3Y.yMin})`);
    assert.ok(
      v1Y.thickness > 0.04,
      `Expected legible VIA1 thickness > 0.04 under adaptive Z-scale, got ${v1Y.thickness}`,
    );
    assert.ok(
      v2Y.thickness > 0.04,
      `Expected legible VIA2 thickness > 0.04 under adaptive Z-scale, got ${v2Y.thickness}`,
    );

    // Under a tight maxPolygons cap, net-coherent budgeting must preserve complete via stacks down to transistors
    const tightScene = extractTapeout3dSceneWithOverlays(tapeout, sta, thermal, { maxPolygons: 12000 });
    for (const lname of ["L2_ACTIVE", "L3_POLY", "L4_CONTACT", "L6_VIA1", "L7_METAL2", "L8_VIA2", "L9_METAL3"]) {
      layerYRange(tightScene.components, lname);
    }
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

  it("applies PLA inference, submodule regions, bit-slices, channels & vintage-nmos generically to a non-6502 CPU", () => {
    const genericCpuSrc = `
      module exec_core(
        input sys_clk,
        input [1:0] fn_sel,
        input [7:0] lhs,
        input [7:0] rhs,
        output reg [7:0] res
      );
        always @(posedge sys_clk) begin
          case (fn_sel)
            2'b00: res <= lhs + rhs;
            2'b01: res <= lhs - rhs;
            2'b10: res <= lhs ^ rhs;
            default: res <= lhs & rhs;
          endcase
        end
      endmodule

      module mini_risc(
        input sys_clk,
        input sys_rst,
        input stall,
        input [7:0] bus_in,
        output reg [11:0] mem_addr,
        output reg [7:0] bus_out,
        output reg mem_wr
      );
        reg [7:0] opcode;
        reg [7:0] acc;
        reg [7:0] idx_reg;
        reg [1:0] fsm_cs;
        reg dec_we;
        reg dec_load;
        reg [1:0] dec_fn;
        reg dec_jmp;
        wire [7:0] exec_res;

        exec_core u_exec (
          .sys_clk(sys_clk),
          .fn_sel(dec_fn),
          .lhs(acc),
          .rhs(idx_reg),
          .res(exec_res)
        );

        always @(posedge sys_clk) begin
          if (sys_rst) begin
            fsm_cs <= 2'b00;
            opcode <= 8'h00;
          end else if (!stall) begin
            fsm_cs <= fsm_cs + 2'b01;
            if (fsm_cs == 2'b00) opcode <= bus_in;
          end
        end

        // 4 independent casex(opcode) decode tables -> should infer a generic PLA_ROM macro
        always @(posedge sys_clk)
          if (fsm_cs == 2'b01 && !stall)
            casex (opcode)
              8'b10xx_xxx1,
              8'b1100_xxxx: dec_we <= 1'b1;
              default:      dec_we <= 1'b0;
            endcase

        always @(posedge sys_clk)
          if (fsm_cs == 2'b01 && !stall)
            casex (opcode)
              8'b01xx_xxxx,
              8'b1001_xxxx: dec_load <= 1'b1;
              default:      dec_load <= 1'b0;
            endcase

        always @(posedge sys_clk)
          if (fsm_cs == 2'b01 && !stall)
            casex (opcode)
              8'b0001_xxxx: dec_fn <= 2'b01;
              8'b0010_xxxx: dec_fn <= 2'b10;
              8'b0011_xxxx: dec_fn <= 2'b11;
              default:      dec_fn <= 2'b00;
            endcase

        always @(posedge sys_clk)
          if (fsm_cs == 2'b01 && !stall)
            casex (opcode)
              8'b111x_xxxx: dec_jmp <= 1'b1;
              default:      dec_jmp <= 1'b0;
            endcase

        always @(posedge sys_clk) begin
          if (sys_rst) begin
            acc <= 8'h00;
            idx_reg <= 8'h00;
            mem_addr <= 12'h000;
            bus_out <= 8'h00;
            mem_wr <= 1'b0;
          end else if (!stall) begin
            acc <= dec_load ? bus_in : exec_res;
            idx_reg <= dec_jmp ? (idx_reg + 8'h01) : bus_in;
            mem_addr <= dec_jmp ? {4'b0000, bus_in} : (mem_addr + 12'h001);
            bus_out <= acc;
            mem_wr <= dec_we;
          end
        end
      endmodule
    `;

    const res = runRtlToGdsiiTapeout(genericCpuSrc, {
      language: "verilog",
      topModule: "mini_risc",
      verifyLec: true,
      techProfile: "vintage-nmos",
      renderPng: true,
      dieImageSize: 256,
    });

    assert.equal(res.lec?.equivalent, true, "Expected generic mini_risc SAT LEC equivalence");
    assert.equal(res.drcDiagnostics.length, 0, "Expected 0 DRC errors on generic mini_risc");
    assert.equal(res.routing.fallbackNetCount, 0, "Expected 0 fallback nets on generic mini_risc");
    assert.ok((res.diePng?.length ?? 0) > 1000, "Expected vintage-nmos die PNG on generic mini_risc");

    // Generic PLA inference on `opcode` (not `IR`)
    const pla = res.placement.cells.find((c) => c.cellType === "PLA_ROM");
    assert.ok(pla, "Expected PLA_ROM macro inferred for generic `opcode` casex tables");
    assert.ok(pla.yDb > res.placement.coreY0Db + res.placement.coreHeightDb * 0.65, "Expected PLA in North band");

    // Generic submodule provenance (`sub:u_exec`, not `alu`)
    const groups = new Set(res.netlist.cells.map((c) => c.regionGroup).filter(Boolean));
    assert.ok(
      groups.has("pla") && groups.has("datapath") && groups.has("sub:u_exec"),
      `Got groups: ${[...groups].join(", ")}`,
    );
  });

  it("tiles a 4-lane GPU shader cluster into a 2x2 grid and runs Sky130 130nm PDK tapeout cleanly", async () => {
    const gpuSrc = `
      module shader_lane(
        input clk,
        input [1:0] op,
        input [7:0] a,
        input [7:0] b,
        output reg [7:0] y
      );
        reg [7:0] acc;
        always @(posedge clk) begin
          case (op)
            2'b00: acc <= a + b;
            2'b01: acc <= a - b;
            2'b10: acc <= a ^ b;
            default: acc <= (a & b) + acc;
          endcase
          y <= acc;
        end
      endmodule

      module gpu_cluster(
        input clk,
        input [1:0] op,
        input [7:0] in_a,
        input [7:0] in_b,
        output [7:0] out0,
        output [7:0] out1,
        output [7:0] out2,
        output [7:0] out3
      );
        shader_lane u_lane0(.clk(clk), .op(op), .a(in_a), .b(in_b), .y(out0));
        shader_lane u_lane1(.clk(clk), .op(op), .a(in_a ^ 8'h55), .b(in_b), .y(out1));
        shader_lane u_lane2(.clk(clk), .op(op), .a(in_a), .b(in_b ^ 8'hAA), .y(out2));
        shader_lane u_lane3(.clk(clk), .op(op), .a(in_a ^ 8'hFF), .b(in_b), .y(out3));
      endmodule
    `;

    const gpuRes = runRtlToGdsiiTapeout(gpuSrc, {
      language: "verilog",
      topModule: "gpu_cluster",
      verifyLec: true,
    });
    assert.equal(gpuRes.lec?.equivalent, true, "Expected 4-lane GPU cluster LEC equivalence");
    assert.equal(gpuRes.drcDiagnostics.length, 0, "Expected 0 DRC errors on 4-lane GPU cluster");
    assert.equal(gpuRes.routing.fallbackNetCount, 0, "Expected 0 fallback nets on 4-lane GPU cluster");

    const cellGroup = new Map(gpuRes.netlist.cells.map((c) => [c.id, c.regionGroup]));
    const tileCenter = (g: string) => {
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (const pc of gpuRes.placement.cells) {
        if (cellGroup.get(pc.id) === g) {
          sx += pc.xDb + pc.macro.widthDb * 0.5;
          sy += pc.yDb + pc.macro.heightDb * 0.5;
          n++;
        }
      }
      return { x: sx / Math.max(1, n), y: sy / Math.max(1, n), n };
    };
    const l0 = tileCenter("sub:u_lane0");
    const l1 = tileCenter("sub:u_lane1");
    const l2 = tileCenter("sub:u_lane2");
    const l3 = tileCenter("sub:u_lane3");
    assert.ok(l0.n > 10 && l1.n > 10 && l2.n > 10 && l3.n > 10, "Expected all 4 shader lanes populated");
    // Verify 2x2 grid separation: lane1 east of lane0, lane3 east of lane2, lanes 2&3 north of lanes 0&1
    assert.ok(l1.x > l0.x + 8000, `Expected u_lane1 east of u_lane0 (${l1.x} > ${l0.x})`);
    assert.ok(l3.x > l2.x + 8000, `Expected u_lane3 east of u_lane2 (${l3.x} > ${l2.x})`);
    assert.ok(l2.y > l0.y + 8000, `Expected u_lane2 north of u_lane0 (${l2.y} > ${l0.y})`);
    assert.ok(l3.y > l1.y + 8000, `Expected u_lane3 north of u_lane1 (${l3.y} > ${l1.y})`);

    // Verify Sky130 130nm PDK tapeout defaults inferPla=false for foundry stdcell compatibility
    const trackId = "sky130_fd_sc_hd";
    const cornerId = SKY130A_MANIFEST.tracks[0]!.corners[0]!.id;
    const fpCells: Record<string, PdkFootprintCell> = {};
    const gdsStructs = [];
    for (const [canonKey, macro] of Object.entries(CLEANROOM_STDCELLS)) {
      const fName = SKY130A_STDCELL_MAP[canonKey as keyof typeof SKY130A_STDCELL_MAP]?.foundryCell ?? canonKey;
      fpCells[fName] = {
        name: fName,
        widthDb: macro.widthDb,
        heightDb: 2720,
        areaUm2: Number((macro.widthDb * 1e-3 * 2.72).toFixed(4)),
        pins: { ...macro.pins },
      };
      gdsStructs.push({ ...macro.structure, name: fName });
    }
    const skyProvider = new MemoryPdkProvider({
      manifest: SKY130A_MANIFEST,
      mslefByTrack: {
        [trackId]: encodeMslef({
          siteWidthDb: 460,
          rowHeightDb: 2720,
          dbUnitToUm: 1e-3,
          cells: fpCells,
        }),
      },
      mslibByTrackCorner: {
        [`${trackId}:${cornerId}`]: encodeMslibArchive(DEFAULT_CLEANROOM_LIBERTY),
      },
      msgdsByTrack: {
        [trackId]: encodeMsgdsArchive(gdsStructs),
      },
    });
    const skyRes = await runRtlToGdsiiTapeoutWithPdk(gpuSrc, skyProvider, {
      topModule: "gpu_cluster",
      verifyLec: true,
      techProfile: "classic",
    });
    assert.equal(skyRes.pdkId, "sky130A");
    assert.equal(skyRes.tapeout.lec?.equivalent, true, "Expected Sky130 GPU cluster LEC equivalence");
    assert.equal(skyRes.tapeout.drcDiagnostics.length, 0, "Expected 0 DRC errors on Sky130 GPU cluster");
    assert.equal(skyRes.tapeout.routing.fallbackNetCount, 0, "Expected 0 fallback nets on Sky130 GPU cluster");
    assert.equal(
      skyRes.tapeout.netlist.cells.some((c) => c.cellType === "PLA_ROM"),
      false,
      "Expected foundry Sky130 PDK to default inferPla=false",
    );
    // Verify top-level routing wires landed on native Sky130 GDS layers (68=met1, 69=met2, 70=met3, 71=met4)
    const skyTop = skyRes.tapeout.library.structures.find((s) => s.name === "gpu_cluster");
    assert.ok(skyTop, "Expected gpu_cluster top structure in Sky130 GDSII");
    const skyPathLayers = new Set(
      skyTop.elements.filter((el) => el.kind === "path").map((el) => (el as { layer: number }).layer),
    );
    assert.ok(
      skyPathLayers.has(68) || skyPathLayers.has(69),
      `Expected native Sky130 met1(68)/met2(69) routing layers, got: ${[...skyPathLayers].join(",")}`,
    );
    assert.equal(skyPathLayers.has(5) || skyPathLayers.has(7), false, "Expected zero cleanroom layers 5/7 on Sky130");

    // Verify bundled 23-cell real SkyWater sky130A-hd.mspdk: 460nm track pitch, staggered tap cells,
    // mcon (67/44) pin-landing vias, PDN via stacks (68/44, 69/44, 70/44), and padlessMacro mode
    const here = dirname(fileURLToPath(import.meta.url));
    const bundledMspdk = new Uint8Array(readFileSync(resolve(here, "../../pdk-sky130/assets/sky130A-hd.mspdk")));
    const bundledProvider = decodeMspdkContainer(bundledMspdk).toMemoryProvider();
    const padlessRes = await runRtlToGdsiiTapeoutWithPdk(gpuSrc, bundledProvider, {
      topModule: "gpu_cluster",
      verifyLec: true,
      techProfile: "classic",
      padlessMacro: true,
      renderPng: true,
      dieImageSize: 256,
    });
    assert.equal(padlessRes.tapeout.lec?.equivalent, true, "Expected bundled Sky130 LEC equivalence");
    assert.equal(padlessRes.tapeout.routing.fallbackNetCount, 0, "Expected 0 fallback nets on bundled Sky130");
    assert.equal(padlessRes.tapeout.placement.siteWidthDb, 460, "Expected 460nm Sky130 site/track pitch");
    const taps = padlessRes.tapeout.placement.tapCells ?? [];
    assert.ok(taps.length > 0, "Expected automatic staggered well-tap cells on Sky130");
    assert.ok(
      taps.every((t) => t.name === "sky130_fd_sc_hd__tapvpwrvgnd_1"),
      "Expected sky130_fd_sc_hd__tapvpwrvgnd_1 well-tap cells",
    );
    const macroTop = padlessRes.tapeout.library.structures.find((s) => s.name === "gpu_cluster")!;
    assert.equal(
      macroTop.elements.some((el) => el.kind === "sref" && el.sname.includes("pad")),
      false,
      "Expected 0 IO_PAD SREFs in padlessMacro mode",
    );
    assert.ok(
      macroTop.elements.some((el) => el.kind === "sref" && el.sname === "sky130_fd_sc_hd__tapvpwrvgnd_1"),
      "Expected tap cell SREFs in Sky130 GDSII top structure",
    );
    const hasBoundary = (layer: number, datatype: number) =>
      macroTop.elements.some((el) => el.kind === "boundary" && el.layer === layer && el.datatype === datatype);
    assert.ok(hasBoundary(67, 44), "Expected Sky130 mcon (67/44) pin-landing via cuts");
    assert.ok(hasBoundary(68, 44), "Expected Sky130 PDN via1 (68/44) cuts");
    assert.ok(hasBoundary(69, 44), "Expected Sky130 PDN via2 (69/44) cuts");
    assert.ok(hasBoundary(70, 44), "Expected Sky130 PDN via3 (70/44) cuts");
    assert.ok((padlessRes.tapeout.diePng?.length ?? 0) > 1000, "Expected bundled Sky130 die PNG");
  });
});

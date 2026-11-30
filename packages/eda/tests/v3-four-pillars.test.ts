// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiLibrary } from "@modelscript/gdsii";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { verifySynthesisEquivalence } from "../src/formal/lec.js";
import { exportSpef, extractRoutedSpefDesign, parseSpef } from "../src/formats/spef.js";
import {
  TapeoutIncrementalSession,
  TileIncrementalDrcEngine,
  VerilogIncrementalSlicer,
} from "../src/incremental/index.js";
import {
  Incremental3dSceneCache,
  assembleTapeoutFromPlacement,
  extractIncrementalTapeoutBaseScene,
  placeGateNetlist,
  routePlacedDesign,
} from "../src/pnr/index.js";
import { runSignoffDrcDeck } from "../src/signoff/lvs-drc.js";
import { IncrementalStaSession, runAffineSetBasedSta } from "../src/sta/index.js";
import { preprocessVerilog, synthesizeVerilogToGateNetlist } from "../src/synth/index.js";
import { simulateGateNetlistWaveform } from "../src/waveform/sim.js";

function verifyZeroCellOverlaps(placement: ReturnType<typeof placeGateNetlist>): void {
  const cells = placement.cells;
  for (let i = 0; i < cells.length; i++) {
    const a = cells[i]!;
    const ax0 = a.xDb;
    const ax1 = a.xDb + a.macro.widthDb;
    const ay0 = a.reflectX ? a.yDb - a.macro.heightDb : a.yDb;
    const ay1 = a.reflectX ? a.yDb : a.yDb + a.macro.heightDb;
    for (let j = i + 1; j < cells.length; j++) {
      const b = cells[j]!;
      const bx0 = b.xDb;
      const bx1 = b.xDb + b.macro.widthDb;
      const by0 = b.reflectX ? b.yDb - b.macro.heightDb : b.yDb;
      const by1 = b.reflectX ? b.yDb : b.yDb + b.macro.heightDb;
      const overlapX = Math.min(ax1, bx1) - Math.max(ax0, bx0);
      const overlapY = Math.min(ay1, by1) - Math.max(ay0, by0);
      assert.ok(
        overlapX <= 0 || overlapY <= 0,
        `Cell overlap between '${a.id}' (${ax0},${ay0}..${ax1},${ay1}) and '${b.id}' (${bx0},${by0}..${bx1},${by1})`,
      );
    }
  }
}

describe("@modelscript/eda v3 Four-Pillar Incremental Silicon Upgrades", () => {
  it("Pillar 1a: preprocesses macros, nested ifdefs, includes, and reports missing includes", () => {
    const src = `
      \`define WIDTH 4
      \`define XOR_OP(a, b) ((a) ^ (b))
      \`define USE_XOR
      \`include "defs.vh"
      \`include "missing_header.vh"
      module pp_demo(
        input [\`WIDTH-1:0] x,
        input [\`WIDTH-1:0] y,
        output wire [\`WIDTH-1:0] z
      );
      \`ifdef USE_XOR
        \`ifndef FORCE_ZERO
          assign z = \`XOR_OP(x, y) & \`EXTRA_MASK;
        \`else
          assign z = 4'h0;
        \`endif
      \`elsif USE_AND
        assign z = x & y;
      \`else
        assign z = x | y;
      \`endif
      endmodule
      \`undef USE_XOR
    `;

    const pp = preprocessVerilog(src, {
      includeFiles: { "defs.vh": "`define EXTRA_MASK 4'hF\n" },
    });
    assert.ok(pp.usedMacros.includes("WIDTH"));
    assert.ok(pp.usedMacros.includes("XOR_OP"));
    assert.ok(pp.usedMacros.includes("EXTRA_MASK"));
    assert.ok(pp.includedFiles.includes("defs.vh"));
    assert.ok(
      pp.diagnostics.some((d) => d.code === "SYNTH_INCLUDE_MISSING" && d.severity === "warning"),
      "Expected SYNTH_INCLUDE_MISSING warning for missing_header.vh",
    );

    const res = synthesizeVerilogToGateNetlist(src, {
      includeFiles: { "defs.vh": "`define EXTRA_MASK 4'hF\n" },
    });
    try {
      const lec = verifySynthesisEquivalence(res.aig, res.netlist);
      assert.equal(lec.equivalent, true, lec.summary);
      assert.ok(res.diagnostics.some((d) => d.code === "SYNTH_INCLUDE_MISSING"));
    } finally {
      res.aig.dispose();
    }
  });

  it("Pillar 1b: elaborates SV typedef enum/struct packed, generate for/if, functions, $clog2, and for loops with passing LEC", () => {
    const svSrc = `
      module sv_elaboration #(
        parameter N = 4,
        parameter INVERT = 1
      )(
        input logic clk,
        input logic [N-1:0] a,
        input logic [N-1:0] b,
        input logic [1:0] op,
        output logic [N-1:0] y_gen,
        output logic [$clog2(16)-1:0] y_func,
        output logic [3:0] y_struct
      );
        typedef enum logic [1:0] {
          OP_AND = 2'd0,
          OP_OR  = 2'd1,
          OP_XOR = 2'd2,
          OP_ADD = 2'd3
        } op_t;

        typedef struct packed {
          logic [3:0] hi;
          logic [3:0] lo;
        } pair_t;

        function automatic [3:0] mix4(input [3:0] d, input [3:0] k);
          integer j;
          reg [3:0] acc;
          begin
            acc = d ^ k;
            for (j = 0; j < 2; j = j + 1) begin
              acc[j] = acc[j] & d[j + 2];
            end
            mix4 = acc;
          end
        endfunction

        genvar g;
        generate
          for (g = 0; g < N; g = g + 1) begin : gen_bits
            if (INVERT != 0) begin
              assign y_gen[g] = ~(a[g] ^ b[g]);
            end else begin
              assign y_gen[g] = a[g] & b[g];
            end
          end
        endgenerate

        pair_t pkt;
        logic [3:0] comb_res;
        always_comb begin
          pkt.hi = a;
          pkt.lo = b;
          y_func = mix4(a, b);
          case (op)
            OP_AND:  comb_res = pkt.hi & pkt.lo;
            OP_OR:   comb_res = pkt.hi | pkt.lo;
            OP_XOR:  comb_res = pkt.hi ^ pkt.lo;
            default: comb_res = pkt.hi + pkt.lo;
          endcase
        end

        always_ff @(posedge clk) begin
          y_struct <= comb_res;
        end
      endmodule
    `;

    const res = synthesizeVerilogToGateNetlist(svSrc, { topModule: "sv_elaboration" });
    try {
      assert.equal(res.diagnostics.filter((d) => d.severity === "error").length, 0);
      assert.equal(res.netlist.outputs.filter((o) => o.startsWith("y_func")).length, 4);
      const lec = verifySynthesisEquivalence(res.aig, res.netlist);
      assert.equal(lec.equivalent, true, `COI LEC failed on SV elaboration: ${lec.summary}`);
    } finally {
      res.aig.dispose();
    }
  });

  it("Pillar 1c: slices and incrementally reparses a single edited always block in Arlet 6502 cpu.v", () => {
    const fixturesDir = resolve(process.cwd(), "../../apps/docs/scripts/fixtures/verilog-6502");
    const cpuSrc = readFileSync(resolve(fixturesDir, "cpu.v"), "utf8");
    const aluSrc = readFileSync(resolve(fixturesDir, "ALU.v"), "utf8");

    const slicer = new VerilogIncrementalSlicer();
    try {
      const r1 = slicer.parseDesignIncremental([aluSrc, cpuSrc]);
      assert.equal(r1.design.syntaxErrors.length, 0);

      const editedCpu = cpuSrc.replace("default: DO = regfile;", "default: DO = ~regfile;");
      assert.notEqual(editedCpu, cpuSrc);
      const r2 = slicer.parseDesignIncremental([aluSrc, editedCpu]);
      assert.equal(r2.design.syntaxErrors.length, 0);
      assert.ok((r2.itemCacheHits ?? 0) > 40, `Expected >40 itemCacheHits, got ${r2.itemCacheHits}`);
      assert.equal(r2.reparsedItems, 1, `Expected 1 reparsed item, got ${r2.reparsedItems}`);
    } finally {
      slicer.dispose();
    }
  });

  it("Pillar 1d: infers behavioral 64x8 SRAM_1RW hard macro, places/routes cleanly, and verifies write/read simulation", () => {
    const sramRtl = `
      module sram_64x8_top(
        input wire clk,
        input wire we,
        input wire [5:0] addr,
        input wire [7:0] wdata,
        output reg [7:0] rdata,
        output wire [7:0] rdata_inv
      );
        reg [7:0] mem [0:63];
        always @(posedge clk) begin
          if (we) begin
            mem[addr] <= wdata;
          end
          rdata <= mem[addr];
        end
        assign rdata_inv = ~rdata;
      endmodule
    `;

    const res = synthesizeVerilogToGateNetlist(sramRtl, { topModule: "sram_64x8_top" });
    try {
      const customMacroNames = Object.keys(res.netlist.customMacros ?? {});
      assert.equal(customMacroNames.length, 1, "Expected 1 inferred SRAM_1RW custom macro");
      assert.ok(
        res.netlist.cells.some((c) => c.cellType === "SRAM_1RW"),
        "Expected SRAM_1RW cell",
      );

      const lec = verifySynthesisEquivalence(res.aig, res.netlist);
      assert.equal(lec.equivalent, true, lec.summary);

      const placement = placeGateNetlist(res.netlist);
      verifyZeroCellOverlaps(placement);
      const sramPlaced = placement.cells.find((c) => c.cellType === "SRAM_1RW");
      assert.ok(sramPlaced && sramPlaced.macro.heightDb > 2720, "Expected multi-row SRAM hard macro");

      const routing = routePlacedDesign(placement);
      assert.equal(routing.fallbackNetCount, 0);

      const tapeout = assembleTapeoutFromPlacement(res.netlist, lec, placement, routing);
      assert.equal(tapeout.drcDiagnostics.length, 0);

      // Cycle 0: write 8'b10101010 (0xAA) at addr 6'd3; Cycle 1: read addr 6'd3; Cycle 2: observe rdata=0xAA, rdata_inv=0x55
      const sim = simulateGateNetlistWaveform(res.netlist, {
        cycles: 3,
        resetCycles: 0,
        stimulus: {
          we: "100",
          "addr[0]": "111",
          "addr[1]": "111",
          "addr[2]": "000",
          "addr[3]": "000",
          "addr[4]": "000",
          "addr[5]": "000",
          "wdata[0]": "000",
          "wdata[1]": "100",
          "wdata[2]": "000",
          "wdata[3]": "100",
          "wdata[4]": "000",
          "wdata[5]": "100",
          "wdata[6]": "000",
          "wdata[7]": "100",
        },
      });
      const rdataStr = [7, 6, 5, 4, 3, 2, 1, 0]
        .map((b) => sim.signals.find((s) => s.name === `rdata[${b}]`)?.values[4])
        .join("");
      const rinvStr = [7, 6, 5, 4, 3, 2, 1, 0]
        .map((b) => sim.signals.find((s) => s.name === `rdata_inv[${b}]`)?.values[4])
        .join("");
      assert.equal(rdataStr, "10101010");
      assert.equal(rinvStr, "01010101");
    } finally {
      res.aig.dispose();
    }
  });

  it("Pillar 2: reduces gateCount and logicDepth via k-cut supergates & inserts HFNS BUF_X4 buffers with passing LEC", () => {
    const combRtl = `
      module datapath_unit(
        input [7:0] a,
        input [7:0] b,
        input [7:0] c,
        input sel,
        output wire [7:0] y,
        output wire parity
      );
        wire [7:0] sum = a + b;
        wire [7:0] xored = a ^ c;
        assign y = sel ? sum : xored;
        assign parity = ^(sum & ~xored);
      endmodule
    `;

    const direct = synthesizeVerilogToGateNetlist(combRtl, { topModule: "datapath_unit", techMapMode: "direct" });
    const cuts = synthesizeVerilogToGateNetlist(combRtl, { topModule: "datapath_unit", techMapMode: "cuts" });
    try {
      const supergates = new Set(["NAND2_X1", "NOR2_X1", "XOR2_X1", "XNOR2_X1", "MUX2_X1", "AOI21_X1", "OAI21_X1"]);
      assert.ok(
        cuts.netlist.cells.some((c) => supergates.has(c.cellType)),
        "Expected k-cut supergate cells to be emitted",
      );
      assert.ok(
        cuts.netlist.gateCount < direct.netlist.gateCount,
        `Expected cuts gateCount (${cuts.netlist.gateCount}) < direct (${direct.netlist.gateCount})`,
      );
      assert.ok(
        cuts.netlist.logicDepth <= direct.netlist.logicDepth,
        `Expected cuts logicDepth (${cuts.netlist.logicDepth}) <= direct (${direct.netlist.logicDepth})`,
      );
      const lec = verifySynthesisEquivalence(cuts.aig, cuts.netlist);
      assert.equal(lec.equivalent, true, lec.summary);
    } finally {
      direct.aig.dispose();
      cuts.aig.dispose();
    }

    const hfnsRtl = `
      module hfns_stress(
        input en,
        input [31:0] d,
        output wire [31:0] q
      );
        assign q = en ? d : ~d;
      endmodule
    `;
    const hfnsRes = synthesizeVerilogToGateNetlist(hfnsRtl, { topModule: "hfns_stress" });
    try {
      assert.ok(
        hfnsRes.netlist.cells.some((c) => c.cellType === "BUF_X4" && c.id.startsWith("hfns__")),
        "Expected HFNS BUF_X4 buffer tree for >24 fanout signal 'en'",
      );
      const lec = verifySynthesisEquivalence(hfnsRes.aig, hfnsRes.netlist);
      assert.equal(lec.equivalent, true, lec.summary);
    } finally {
      hfnsRes.aig.dispose();
    }
  });

  it("Pillar 3: PathFinder achieves 0 fallback/shorts, 2-level H-tree CTS (>=16 sinks), and direct SPEF parity", () => {
    const htreeRtl = `
      module htree_wide_pipe(
        input clk,
        input rst,
        input [31:0] a,
        input [31:0] b,
        input sel,
        output reg [31:0] q
      );
        wire [31:0] muxed = sel ? (a + b) : (a ^ b);
        always @(posedge clk) begin
          if (rst) q <= 32'd0;
          else q <= muxed;
        end
      endmodule
    `;

    const res = synthesizeVerilogToGateNetlist(htreeRtl, { topModule: "htree_wide_pipe" });
    const cleanRes = synthesizeVerilogToGateNetlist(
      `
      module add4_clean(input clk, input [3:0] a, b, output reg [3:0] y);
        always @(posedge clk) y <= a + b;
      endmodule
    `,
      { topModule: "add4_clean" },
    );
    try {
      const pClean = placeGateNetlist(cleanRes.netlist);
      const rClean = routePlacedDesign(pClean);
      assert.equal(rClean.fallbackNetCount, 0, "Expected 0 fallback nets on add4_clean");
      assert.equal(rClean.shortCount, 0, "Expected 0 remaining shorts on add4_clean");

      const placement = placeGateNetlist(res.netlist);
      const noNeg = routePlacedDesign(placement, { maxRipupIterations: 0 });
      const routing = routePlacedDesign(placement);

      assert.ok(noNeg.fallbackNetCount > 0, "Expected un-negotiated routing to require fallbacks");
      assert.equal(routing.fallbackNetCount, 0, "Expected 0 fallback nets from PathFinder router");
      assert.ok(routing.clockSinks >= 16);
      assert.ok(
        routing.wires.some((w) => w.isClock && w.layer === 11),
        "Expected 2-level H-tree M4 (layer 11) vertical trunk",
      );
      assert.ok(
        routing.wires.some((w) => w.isClock && w.layer === 9),
        "Expected 2-level H-tree M3 (layer 9) sub-spines",
      );
      assert.ok(
        routing.vias.some((v) => v.viaLayer === 10),
        "Expected VIA3 (layer 10) connecting M3 sub-spines to M4 H-tree trunk",
      );

      const directSpef = extractRoutedSpefDesign(routing, placement);
      const roundTripped = parseSpef(exportSpef(routing, placement));
      assert.equal(Object.keys(directSpef.nets).length, Object.keys(roundTripped.nets).length);
      let directTotalCap = 0;
      let parsedTotalCap = 0;
      for (const [netName, netSpec] of Object.entries(directSpef.nets)) {
        directTotalCap += Number(netSpec.totalCapFf.toFixed(4));
        parsedTotalCap += roundTripped.nets[netName]?.totalCapFf ?? 0;
      }
      assert.ok(
        Math.abs(directTotalCap - parsedTotalCap) < 1e-3,
        `SPEF cap mismatch: direct=${directTotalCap}, parsed=${parsedTotalCap}`,
      );
    } finally {
      res.aig.dispose();
      cleanRes.aig.dispose();
    }
  });

  it("Pillar 4a: runs tile-dirty DRC & 3D extraction, cross-hierarchy signoff DRC (GDS5008/GDS5009), and cone STA", () => {
    const p4Rtl = `
      module p4_signoff_unit(
        input clk,
        input rst,
        input [7:0] a,
        input [7:0] b,
        input sel,
        output reg [7:0] y
      );
        wire [7:0] comb = sel ? (a + b) : (a ^ b);
        always @(posedge clk) begin
          if (rst) y <= 8'd0;
          else y <= comb;
        end
      endmodule
    `;

    const s1 = synthesizeVerilogToGateNetlist(p4Rtl, { topModule: "p4_signoff_unit" });
    const p1 = placeGateNetlist(s1.netlist);
    const r1 = routePlacedDesign(p1);
    const t1 = assembleTapeoutFromPlacement(s1.netlist, null, p1, r1);

    const tileDrc = new TileIncrementalDrcEngine();
    const drcCold = tileDrc.checkIncremental(p1, r1);
    assert.equal(drcCold.mode, "cold");
    assert.equal(drcCold.diagnostics.length, 0);

    // Localized routing wire perturbation -> small dirty tile subset (< 64 / 256)
    const rEcoLocal = {
      ...r1,
      wires: r1.wires.map((w, idx) =>
        idx === 0 ? { ...w, points: w.points.map((pt) => ({ x: pt.x + 1, y: pt.y })) } : w,
      ),
    };
    const drcEco = tileDrc.checkIncremental(p1, rEcoLocal);
    assert.equal(drcEco.mode, "tile-eco");
    assert.ok(drcEco.dirtyTileCount < 64, `Expected dirtyTileCount < 64, got ${drcEco.dirtyTileCount}`);

    // Inject localized spacing violation on M1 -> caught by tile DRC
    const rShort = {
      ...r1,
      wires: [
        ...r1.wires,
        {
          net: "__bad_1",
          layer: 5,
          widthDb: 200,
          points: [
            { x: p1.coreX0Db + 2000, y: p1.coreY0Db + 2000 },
            { x: p1.coreX0Db + 4000, y: p1.coreY0Db + 2000 },
          ],
        },
        {
          net: "__bad_2",
          layer: 5,
          widthDb: 200,
          points: [
            { x: p1.coreX0Db + 2000, y: p1.coreY0Db + 2250 },
            { x: p1.coreX0Db + 4000, y: p1.coreY0Db + 2250 },
          ],
        },
      ],
    };
    const drcViol = tileDrc.checkIncremental(p1, rShort);
    assert.ok(
      drcViol.diagnostics.some((d) => d.id === "GDS5002"),
      "Expected GDS5002 spacing violation",
    );

    // Incremental 3D tile cache: localized edit re-extrudes < 64 / 256 tiles
    const cache3d = new Incremental3dSceneCache();
    const b1 = extractIncrementalTapeoutBaseScene(t1, cache3d);
    assert.equal(b1.dirtyTiles, 256);
    const tEcoLocal = assembleTapeoutFromPlacement(s1.netlist, null, p1, rEcoLocal);
    const b2 = extractIncrementalTapeoutBaseScene(tEcoLocal, cache3d);
    assert.ok(b2.dirtyTiles > 0 && b2.dirtyTiles < 64, `Expected 0 < dirtyTiles < 64, got ${b2.dirtyTiles}`);

    // Cross-hierarchy signoff DRC: cleanroom passes; off-grid via triggers GDS5008
    const cleanSignoff = runSignoffDrcDeck(t1.library, {
      routing: r1,
      placement: p1,
      manufacturingGridDb: 5,
      minMetalDensity: 0,
      maxMetalDensity: 3,
      minAreaUm2: 0,
    });
    assert.equal(cleanSignoff.violations.length, 0);

    const syntheticOffGridLib: GdsiiLibrary = {
      version: 600,
      name: "SIGNOFF",
      units: { dbUnitInUserUnits: 1e-3, dbUnitInMeters: 1e-9 },
      structures: [{ name: "TOP", elements: [] }],
    };
    const badRouting = {
      ...r1,
      vias: [{ net: "n0", viaLayer: 6, xDb: 403, yDb: 400 }],
    };
    const badSignoff = runSignoffDrcDeck(syntheticOffGridLib, {
      routing: badRouting,
      manufacturingGridDb: 5,
      checkViaEnclosure: true,
      minMetalDensity: 0,
      maxMetalDensity: 1,
      minAreaUm2: 0,
    });
    assert.ok(
      badSignoff.diagnostics.some((d) => d.id === "GDS5008"),
      "Expected GDS5008 off-grid violation",
    );
    assert.ok(
      badSignoff.diagnostics.some((d) => d.id === "GDS5009"),
      "Expected GDS5009 missing via enclosure",
    );

    // Incremental STA session: cold -> clock-only -> cone-eco parity with runAffineSetBasedSta
    const staSess = new IncrementalStaSession();
    const spef1 = extractRoutedSpefDesign(r1, p1);
    const stCold = staSess.run(s1.netlist, { clockPeriodNs: 10.0, spef: spef1 });
    assert.equal(stCold.mode, "cold");

    const stClkOnly = staSess.run(s1.netlist, { clockPeriodNs: 5.0, spef: spef1 });
    assert.equal(stClkOnly.mode, "clock-only");
    assert.equal(stClkOnly.propagatedCells, 0);

    // Edit one output buffer in a copy of netlist -> cone-eco matches full STA within 1e-6
    const modNetlist = {
      ...s1.netlist,
      cells: s1.netlist.cells.map((c, idx) =>
        idx === s1.netlist.cells.length - 1 ? { ...c, cellType: "BUF_X4" as const } : c,
      ),
    };
    const stCone = staSess.run(modNetlist, { clockPeriodNs: 5.0, spef: spef1 });
    const stRef = runAffineSetBasedSta(modNetlist, { clockPeriodNs: 5.0, spef: spef1 });
    assert.equal(stCone.mode, "cone-eco");
    assert.ok(stCone.propagatedCells < 20, `Expected localized cone propagation, got ${stCone.propagatedCells}`);
    assert.ok(
      Math.abs(stCone.result.wnsNs - stRef.wnsNs) < 1e-6,
      `STA parity drift: cone=${stCone.result.wnsNs}, ref=${stRef.wnsNs}`,
    );

    s1.aig.dispose();
  });

  it("Pillar 4b: executes TapeoutIncrementalSession with preprocessor defines, STA-only, and ECO paths", () => {
    const rtl = `
      \`ifndef GAIN
        \`define GAIN 1
      \`endif
      module inc_pp_top(
        input wire clk,
        input wire [3:0] a,
        input wire [3:0] b,
        output reg [3:0] y
      );
        always @(posedge clk) begin
          y <= (a + b) ^ \`GAIN;
        end
      endmodule
    `;

    const session = new TapeoutIncrementalSession();
    try {
      const rCold = session.run({ rtlSource: rtl, topModule: "inc_pp_top", clockPeriodNs: 10.0, verifyLec: true });
      assert.equal(rCold.stats.lastMode, "cold-pnr");
      assert.equal(rCold.tapeout.lec?.equivalent, true);

      const rSta = session.run({ rtlSource: rtl, topModule: "inc_pp_top", clockPeriodNs: 4.0, verifyLec: true });
      assert.equal(rSta.stats.lastMode, "sta-only");

      const rDefEco = session.run({
        rtlSource: rtl,
        topModule: "inc_pp_top",
        clockPeriodNs: 4.0,
        defines: { GAIN: "2" },
        verifyLec: true,
      });
      assert.equal(rDefEco.tapeout.lec?.equivalent, true);
      assert.equal(rDefEco.tapeout.drcDiagnostics.length, 0);
    } finally {
      session.dispose();
    }
  });
});

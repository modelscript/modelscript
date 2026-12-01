// SPDX-License-Identifier: AGPL-3.0-or-later

import { decodeGdsiiBinary } from "@modelscript/gdsii";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runRtlToGdsiiTapeoutWithPdk, type MemoryPdkProvider, type StdCellKind } from "../src/pdk/index.js";
import { SKY130A_ROUTING_GDS_LAYER_MAP, assembleTapeoutFromPlacement, type PlacementResult } from "../src/pnr/index.js";
import { verifyGdsiiLvs } from "../src/signoff/lvs-drc.js";
import type { MappedGateNetlist } from "../src/synth/synthesize.js";

const HERE = dirname(fileURLToPath(import.meta.url));

async function createBundledSky130PdkProvider(): Promise<MemoryPdkProvider> {
  const entry = resolve(HERE, "../../pdk-sky130/dist/src/index.js");
  const mod = (await import(pathToFileURL(entry).href)) as {
    createBundledSky130PdkProvider: () => MemoryPdkProvider;
  };
  return mod.createBundledSky130PdkProvider();
}

const COUNTER8_VERILOG = `
module counter8(
  input clk,
  input rst,
  input en,
  input load,
  input [7:0] d,
  output reg [7:0] q
);
  always @(posedge clk) begin
    if (rst) q <= 8'h00;
    else if (load) q <= d;
    else if (en) q <= q + 8'h01;
  end
endmodule
`;

const ALU16_VERILOG = `
module alu16(
  input clk,
  input [1:0] op,
  input [15:0] a,
  input [15:0] b,
  output reg [15:0] y
);
  always @(posedge clk) begin
    case (op)
      2'b00: y <= a + b;
      2'b01: y <= a - b;
      2'b10: y <= a ^ b;
      default: y <= ~(a | b);
    endcase
  end
endmodule
`;

const SPI_MASTER_VERILOG = `
module spi_master(
  input clk,
  input rst,
  input start,
  input [7:0] tx_data,
  input miso,
  output reg sclk,
  output reg mosi,
  output reg cs_n,
  output reg done,
  output reg [7:0] rx_data
);
  reg [3:0] bit_cnt;
  reg [7:0] shreg;
  reg active;
  always @(posedge clk) begin
    if (rst) begin
      active <= 1'b0;
      cs_n <= 1'b1;
      sclk <= 1'b0;
      mosi <= 1'b0;
      done <= 1'b0;
      bit_cnt <= 4'd0;
      shreg <= 8'h00;
      rx_data <= 8'h00;
    end else if (!active) begin
      done <= 1'b0;
      sclk <= 1'b0;
      if (start) begin
        active <= 1'b1;
        cs_n <= 1'b0;
        shreg <= tx_data;
        mosi <= tx_data[7];
        bit_cnt <= 4'd8;
      end else begin
        cs_n <= 1'b1;
      end
    end else begin
      if (!sclk) begin
        sclk <= 1'b1;
        rx_data <= {rx_data[6:0], miso};
      end else begin
        sclk <= 1'b0;
        if (bit_cnt == 4'd1) begin
          active <= 1'b0;
          cs_n <= 1'b1;
          done <= 1'b1;
          bit_cnt <= 4'd0;
        end else begin
          bit_cnt <= bit_cnt - 4'd1;
          shreg <= {shreg[6:0], 1'b0};
          mosi <= shreg[6];
        end
      end
    end
  end
endmodule
`;

const UART_TX_VERILOG = `
module uart_tx(
  input clk,
  input rst,
  input send,
  input [7:0] data_in,
  output reg tx,
  output reg busy
);
  reg [3:0] div_cnt;
  reg [3:0] bit_idx;
  reg [9:0] frame;
  always @(posedge clk) begin
    if (rst) begin
      tx <= 1'b1;
      busy <= 1'b0;
      div_cnt <= 4'd0;
      bit_idx <= 4'd0;
      frame <= 10'h3FF;
    end else if (!busy) begin
      tx <= 1'b1;
      if (send) begin
        busy <= 1'b1;
        frame <= {1'b1, data_in, 1'b0};
        bit_idx <= 4'd0;
        div_cnt <= 4'd0;
      end
    end else if (div_cnt == 4'd7) begin
      div_cnt <= 4'd0;
      tx <= frame[0];
      frame <= {1'b1, frame[9:1]};
      if (bit_idx == 4'd9) begin
        busy <= 1'b0;
        bit_idx <= 4'd0;
      end else begin
        bit_idx <= bit_idx + 4'd1;
      end
    end else begin
      div_cnt <= div_cnt + 4'd1;
    end
  end
endmodule
`;

function assertNoRowOverlaps(placement: PlacementResult): void {
  const byRow = new Map<number, typeof placement.cells>();
  for (const c of placement.cells) {
    const arr = byRow.get(c.rowIndex) ?? [];
    arr.push(c);
    byRow.set(c.rowIndex, arr);
  }
  for (const rowCells of byRow.values()) {
    rowCells.sort((a, b) => a.xDb - b.xDb);
    for (let i = 1; i < rowCells.length; i++) {
      const prev = rowCells[i - 1]!;
      const curr = rowCells[i]!;
      assert.ok(
        prev.xDb + prev.macro.widthDb <= curr.xDb,
        `Stdcell overlap in row ${curr.rowIndex}: ${prev.id} ends at ${prev.xDb + prev.macro.widthDb} > ${curr.xDb}`,
      );
    }
  }
}

function remapNetlistToFoundry(
  netlist: MappedGateNetlist,
  stdCellMap: Partial<Record<StdCellKind | "FILL_X1" | "IO_PAD", { foundryCell: string }>>,
): MappedGateNetlist {
  return {
    ...netlist,
    cells: netlist.cells.map((c) => ({
      ...c,
      cellType: (stdCellMap[c.cellType]?.foundryCell ?? c.cellType) as MappedGateNetlist["cells"][number]["cellType"],
    })),
  };
}

describe("Sky130 5-Design Physical Closure, Filler/Diode Assembly & LVS Suite", () => {
  const smallDesigns = [
    { name: "counter8", src: COUNTER8_VERILOG, maxShorts: 0 },
    { name: "alu16", src: ALU16_VERILOG, maxShorts: 5 },
    { name: "spi_master", src: SPI_MASTER_VERILOG, maxShorts: 0 },
    { name: "uart_tx", src: UART_TX_VERILOG, maxShorts: 0 },
  ] as const;

  for (const d of smallDesigns) {
    it(`routes ${d.name} on Sky130 with 0 fallback nets, clean LVS, and valid GDSII`, async () => {
      const provider = await createBundledSky130PdkProvider();
      const manifest = await provider.getManifest();
      const track = manifest.tracks[0]!;

      const res = await runRtlToGdsiiTapeoutWithPdk(d.src, provider, {
        topModule: d.name,
        padlessMacro: true,
        verifyLec: true,
      });

      const { tapeout } = res;
      console.log(
        `[sky130:${d.name}] cells=${tapeout.netlist.cells.length} wires=${tapeout.routing.wires.length} vias=${tapeout.routing.vias.length} fallback=${tapeout.routing.fallbackNetCount} shorts=${tapeout.routing.shortCount} internalDrc=${tapeout.drcDiagnostics.length}`,
      );

      assert.equal(res.pdkId, "sky130A");
      assert.equal(tapeout.lec?.equivalent, true, `${d.name} SAT LEC failed`);
      assert.equal(tapeout.routing.fallbackNetCount, 0, `${d.name} should have 0 fallback nets`);
      assert.ok(
        tapeout.routing.shortCount <= d.maxShorts,
        `${d.name} shortCount=${tapeout.routing.shortCount} exceeded baseline bound ${d.maxShorts}`,
      );
      assertNoRowOverlaps(tapeout.placement);

      const foundryNetlist = remapNetlistToFoundry(tapeout.netlist, track.stdCellMap);
      const lvs = verifyGdsiiLvs(foundryNetlist, tapeout.placement);
      assert.equal(lvs.equivalent, true, `${d.name} topological LVS failed: ${lvs.summary}`);

      const decoded = decodeGdsiiBinary(tapeout.gdsBytes);
      const top = decoded.structures.find((s) => s.name === d.name);
      assert.ok(top, `${d.name} top structure missing in decoded GDSII`);
      const hasSky130Routing = top.elements.some(
        (el) => (el.kind === "path" || el.kind === "boundary") && el.layer >= 68 && el.layer <= 72,
      );
      assert.ok(hasSky130Routing, `${d.name} GDSII missing Sky130 routing layers (68..72)`);
    });
  }

  it("inserts sky130_fd_sc_hd__fill_8/4/2/1, optional diode_2 hooks, and hole/min-area repairs", async () => {
    const provider = await createBundledSky130PdkProvider();
    const manifest = await provider.getManifest();
    const track = manifest.tracks[0]!;
    const footprints = await provider.getFootprints(track.id);

    const baseRes = await runRtlToGdsiiTapeoutWithPdk(ALU16_VERILOG, provider, {
      topModule: "alu16",
      padlessMacro: true,
      verifyLec: false,
    });
    const { tapeout } = baseRes;

    const physicalCells = [
      "sky130_fd_sc_hd__fill_8",
      "sky130_fd_sc_hd__fill_4",
      "sky130_fd_sc_hd__fill_2",
      "sky130_fd_sc_hd__fill_1",
      "sky130_fd_sc_hd__diode_2",
    ];
    const streamed = await provider.getCellGdsMacros(track.id, physicalCells);
    const cellMacros: Record<string, (typeof tapeout.placement.cells)[number]["macro"]> = {};
    for (const c of tapeout.placement.cells) cellMacros[c.macro.name] = c.macro;
    for (const name of physicalCells) {
      const fp = footprints.cells[name];
      const st = streamed[name];
      if (fp && st) {
        cellMacros[name] = {
          name,
          widthDb: fp.widthDb,
          heightDb: fp.heightDb,
          areaUm2: fp.areaUm2,
          pins: fp.pins,
          structure: st,
        };
      }
    }

    const assembled = assembleTapeoutFromPlacement(tapeout.netlist, tapeout.lec, tapeout.placement, tapeout.routing, {
      cellMacros,
      fillerName: "sky130_fd_sc_hd__fill_1",
      ioPadName: track.stdCellMap.IO_PAD?.foundryCell ?? "sky130_fd_sc_hd__buf_4",
      dbUnitInMeters: footprints.dbUnitToUm * 1e-6,
      gdsLayerMap: SKY130A_ROUTING_GDS_LAYER_MAP,
      padlessMacro: true,
      insertAntennaDiodes: true,
      renderPng: false,
    });

    const decoded = decodeGdsiiBinary(assembled.gdsBytes);
    const top = decoded.structures.find((s) => s.name === "alu16");
    assert.ok(top, "Expected alu16 top structure");

    const refCounts = new Map<string, number>();
    let repairMetalCount = 0;
    for (const el of top.elements) {
      if (el.kind === "sref" || el.kind === "aref") {
        const mult = el.kind === "aref" ? el.columns * el.rows : 1;
        refCounts.set(el.sname, (refCounts.get(el.sname) ?? 0) + mult);
      } else if (el.kind === "boundary" && el.layer >= 68 && el.layer <= 72 && el.datatype === 20) {
        repairMetalCount++;
      }
    }

    const fill8 = refCounts.get("sky130_fd_sc_hd__fill_8") ?? 0;
    const fill4 = refCounts.get("sky130_fd_sc_hd__fill_4") ?? 0;
    const fill2 = refCounts.get("sky130_fd_sc_hd__fill_2") ?? 0;
    const fill1 = refCounts.get("sky130_fd_sc_hd__fill_1") ?? 0;
    const diode2 = refCounts.get("sky130_fd_sc_hd__diode_2") ?? 0;
    console.log(
      `[sky130:fill+diode] fill_8=${fill8} fill_4=${fill4} fill_2=${fill2} fill_1=${fill1} diode_2=${diode2} metalPatches=${repairMetalCount}`,
    );

    assert.ok(fill8 > 0, "Expected multi-width greedy sky130_fd_sc_hd__fill_8 insertion");
    assert.ok(fill8 + fill4 + fill2 + fill1 > 0, "Expected Sky130 filler instances across row gaps");
    assert.ok(diode2 > 0, "Expected optional sky130_fd_sc_hd__diode_2 hooks on long nets");
    assert.ok(repairMetalCount > 0, "Expected Sky130 via-pad / min-area / hole repair metal patches");
  });

  it("completes Sky130 PnR, SAT LEC, and topological LVS on Arlet 6502 (cpu.v + ALU.v)", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const fixturesDir = resolve(here, "../../../apps/docs/scripts/fixtures/verilog-6502");
    const cpuSrc = readFileSync(resolve(fixturesDir, "cpu.v"), "utf8");
    const aluSrc = readFileSync(resolve(fixturesDir, "ALU.v"), "utf8");

    const provider = await createBundledSky130PdkProvider();
    const manifest = await provider.getManifest();
    const track = manifest.tracks[0]!;

    const res = await runRtlToGdsiiTapeoutWithPdk(cpuSrc, provider, {
      topModule: "cpu",
      extraSources: [aluSrc],
      padlessMacro: true,
      verifyLec: true,
      clockPeriodNs: 20.0,
    });

    const { tapeout } = res;
    console.log(
      `[sky130:cpu_6502] cells=${tapeout.netlist.cells.length} wires=${tapeout.routing.wires.length} vias=${tapeout.routing.vias.length} fallback=${tapeout.routing.fallbackNetCount} shorts=${tapeout.routing.shortCount} internalDrc=${tapeout.drcDiagnostics.length}`,
    );

    assert.equal(tapeout.lec?.equivalent, true, "cpu_6502 SAT LEC failed");
    assert.ok(tapeout.netlist.cells.length > 2000, `Expected >2000 cells, got ${tapeout.netlist.cells.length}`);
    assertNoRowOverlaps(tapeout.placement);

    const foundryNetlist = remapNetlistToFoundry(tapeout.netlist, track.stdCellMap);
    const lvs = verifyGdsiiLvs(foundryNetlist, tapeout.placement);
    assert.equal(lvs.equivalent, true, `cpu_6502 topological LVS failed: ${lvs.summary}`);

    assert.ok(tapeout.routing.wires.length > 10_000, "Expected dense M1-M5 routing segments on 6502");
    assert.ok(tapeout.routing.vias.length > 10_000, "Expected dense via stack count on 6502");
    // Checkpoint guard: verify routing completed without hanging and record exact fallback/short metrics
    assert.ok(Number.isFinite(tapeout.routing.fallbackNetCount));
    assert.ok(
      tapeout.routing.fallbackNetCount <= 50,
      `cpu_6502 fallback regressions: ${tapeout.routing.fallbackNetCount}`,
    );
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { runLibreLaneBackend } from "../src/backends/index.js";
import { exportSpef, parseSpef } from "../src/formats/index.js";
import { extractTapeout3dCadWithOverlays, placeGateNetlist, runRtlToGdsiiTapeout } from "../src/pnr/index.js";
import { runElectroThermalDieAnalysis } from "../src/signoff/index.js";
import { runAffineSetBasedSta } from "../src/sta/index.js";
import {
  detectRtlLanguage,
  synthesizeVhdlToGateNetlist,
  type MappedGateCell,
  type MappedGateNetlist,
} from "../src/synth/index.js";
import { simulateGateNetlistWaveform } from "../src/waveform/index.js";

const VHDL_COUNTER_ALU = `
library ieee;
use ieee.std_logic_1164.all;

entity vhdl_alu_reg is
  port (
    clk : in std_logic;
    rst : in std_logic;
    a   : in std_logic;
    b   : in std_logic;
    sel : in std_logic;
    y   : out std_logic
  );
end entity;

architecture rtl of vhdl_alu_reg is
  signal comb_q : std_logic;
begin
  comb_q <= (a and b) when sel = '1' else (a xor b);
  process (clk)
  begin
    if rising_edge(clk) then
      if rst = '1' then
        y <= '0';
      else
        y <= comb_q;
      end if;
    end if;
  end process;
end architecture;
`;

describe("EDA Phase 4 Polish: VHDL Synthesis, 3D Overlays, Electrostatic Placer & LibreLane", () => {
  it("synthesizes and tapes out VHDL RTL directly into binary GDSII with passing SAT LEC", () => {
    assert.equal(detectRtlLanguage(VHDL_COUNTER_ALU), "vhdl");
    assert.equal(detectRtlLanguage("module top(input a, output y); assign y = ~a; endmodule"), "verilog");

    const synth = synthesizeVhdlToGateNetlist(VHDL_COUNTER_ALU);
    assert.equal(synth.netlist.moduleName, "vhdl_alu_reg");
    assert.ok(synth.netlist.gateCount >= 2);

    const tapeout = runRtlToGdsiiTapeout(VHDL_COUNTER_ALU);
    assert.equal(tapeout.moduleName, "vhdl_alu_reg");
    assert.equal(tapeout.lec?.equivalent, true);
    assert.ok(tapeout.gdsBytes.byteLength > 100);
    assert.equal(tapeout.drcDiagnostics.filter((d) => d.severity === "error").length, 0);
  });

  it("extracts 3D GDSII CAD meshes with elevated Thermal Heatmap and Critical Path overlays", () => {
    const tapeout = runRtlToGdsiiTapeout(`
      module pipe_adder(input clk, input rst, input a, input b, input c, output reg q);
        always @(posedge clk) begin
          if (rst) q <= 1'b0;
          else q <= (a & b) ^ (c | ~a);
        end
      endmodule
    `);
    const spef = parseSpef(exportSpef(tapeout.routing, tapeout.placement));
    const sta = runAffineSetBasedSta(tapeout.netlist, { spef, clockPeriodNs: 5.0 });
    const thermal = runElectroThermalDieAnalysis(tapeout.placement, { clockFreqMHz: 250 });

    const components = extractTapeout3dCadWithOverlays(tapeout, sta, thermal);
    const names = new Set(components.map((c) => c.name));
    assert.ok(names.has("Silicon_Substrate"));
    assert.ok(names.has("Overlay_Thermal_Heatmap"));
    assert.ok(names.has("Overlay_Critical_Path"));

    const thermComp = components.find((c) => c.name === "Overlay_Thermal_Heatmap")!;
    assert.ok(thermComp.proceduralMesh.indices.length > 0);
    const critComp = components.find((c) => c.name === "Overlay_Critical_Path")!;
    assert.ok(critComp.proceduralMesh.indices.length > 0);
  });

  it("places >200 standard cells cleanly with Neumann Poisson electrostatic global placement and zero overlap", () => {
    const cellCount = 300;
    const cells: MappedGateCell[] = [];
    const nets = new Set<string>(["clk", "rst", "in0", "in1", "out0"]);
    let prevNet = "in0";

    for (let i = 0; i < cellCount; i++) {
      const nextNet = i === cellCount - 1 ? "out0" : `n_${i}`;
      nets.add(nextNet);
      const cellType = i % 4 === 0 ? "NAND2_X1" : i % 4 === 1 ? "XOR2_X1" : i % 4 === 2 ? "AND2_X1" : "OR2_X1";
      cells.push({
        id: `cell_${i}`,
        cellType,
        inputs: { A: prevNet, B: i % 2 === 0 ? "in1" : "in0" },
        outputs: { Y: nextNet },
      });
      prevNet = nextNet;
    }

    const bigNetlist: MappedGateNetlist = {
      moduleName: "big_chain_300",
      inputs: ["clk", "rst", "in0", "in1"],
      outputs: ["out0"],
      clockNet: "clk",
      resetNet: "rst",
      cells,
      nets: [...nets],
      gateCount: cellCount,
      cellAreaUm2: cellCount * 2.0,
      logicDepth: cellCount,
    };

    const placed = placeGateNetlist(bigNetlist, { utilization: 0.65, placerMode: "auto" });
    assert.equal(placed.cells.length, cellCount);
    assert.ok(placed.numRows >= 4);
    assert.ok(placed.hpwlUm > 0);

    // Check zero intra-row horizontal overlap and valid core bounds
    const byRow = new Map<number, typeof placed.cells>();
    for (const pc of placed.cells) {
      assert.ok(pc.xDb >= placed.coreX0Db);
      assert.ok(pc.xDb + pc.macro.widthDb <= placed.coreX0Db + placed.coreWidthDb);
      const rowList = byRow.get(pc.rowIndex) ?? [];
      rowList.push(pc);
      byRow.set(pc.rowIndex, rowList);
    }
    for (const rowCells of byRow.values()) {
      const sorted = [...rowCells].sort((a, b) => a.xDb - b.xDb);
      for (let i = 1; i < sorted.length; i++) {
        assert.ok(sorted[i]!.xDb >= sorted[i - 1]!.xDb + sorted[i - 1]!.macro.widthDb);
      }
    }
  });

  it("stages LibreLane project files cleanly and degrades gracefully if librelane CLI is absent", () => {
    const tmpStageDir = path.resolve(import.meta.dirname, ".tmp-librelane-stage");
    try {
      const res = runLibreLaneBackend({
        designName: "stage_alu",
        verilogFiles: ["stage_alu.v"],
        verilogSources: { "stage_alu.v": "module stage_alu(input a, output y); assign y = ~a; endmodule\n" },
        outputDir: tmpStageDir,
        pdk: "sky130A",
        execute: true,
      });

      assert.ok(res.configPath && fs.existsSync(res.configPath));
      assert.ok(res.sdcPath && fs.existsSync(res.sdcPath));
      assert.ok(fs.existsSync(path.join(tmpStageDir, "stage_alu.v")));
      assert.ok(["completed", "unavailable", "failed"].includes(res.status));
      assert.ok(res.bundle.cliCommand.includes("librelane --pdk sky130A"));
    } finally {
      fs.rmSync(tmpStageDir, { recursive: true, force: true });
    }
  });

  it("simulates synthesized gate netlists into 4-state DigitalWaveforms", () => {
    const synth = synthesizeVhdlToGateNetlist(VHDL_COUNTER_ALU);
    const wf = simulateGateNetlistWaveform(synth.netlist, { cycles: 8, clockPeriodNs: 5 });
    assert.equal(wf.times.length, 16);
    assert.ok(wf.signals.length >= 4);
    assert.equal(wf.signals[0]!.values.length, 16);
  });
});

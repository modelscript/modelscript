// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runMixedSignalRcCoSim } from "../src/cosim/index.js";
import {
  DEFAULT_CLEANROOM_LIBERTY,
  bilinearLookupNldm,
  computeSpefElmoreDelayNs,
  exportDef,
  exportSdc,
  exportSpef,
  parseDef,
  parseLef,
  parseLiberty,
  parseSdc,
  parseSpef,
} from "../src/formats/index.js";
import { runRtlToGdsiiTapeout } from "../src/pnr/index.js";
import { contractEdaDesignSpace, runAffineSetBasedSta } from "../src/sta/index.js";

const SAMPLE_LIB = `
library(sky130_demo) {
  capacitive_load_unit(1, pf);
  nom_voltage : 1.8;
  nom_temperature : 25;
  cell(INV_X1) {
    area : 2.504;
    pin(A) { direction : input; capacitance : 0.003; }
    pin(Y) {
      direction : output;
      timing() {
        related_pin : "A";
        cell_rise(delay_template_2x2) {
          index_1("0.05, 0.25");
          index_2("0.01, 0.05");
          values("0.04, 0.12", "0.09, 0.21");
        }
      }
    }
  }
}
`;

const SAMPLE_LEF = `
UNITS
  DATABASE MICRONS 1000 ;
END UNITS
LAYER met1
  TYPE ROUTING ;
  DIRECTION HORIZONTAL ;
  PITCH 0.4 ;
  WIDTH 0.2 ;
  SPACING 0.2 ;
END met1
MACRO INV_X1
  CLASS CORE ;
  SIZE 1.2 BY 2.8 ;
  PIN A
  END PIN
  PIN Y
  END PIN
END INV_X1
`;

const SAMPLE_SDC = `
create_clock -name core_clk -period 4.0 [get_ports clk]
set_clock_uncertainty 0.08 [all_clocks]
set_input_delay 0.25 -clock core_clk [get_ports a]
set_output_delay 0.30 -clock core_clk [get_ports y]
`;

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

describe("@modelscript/eda Phase 3: Open PDK Formats, Affine PVT STA, HC4 Feasibility & Mixed-Signal Co-Sim", () => {
  it("parses Liberty NLDM tables and performs bilinear delay lookup", () => {
    const lib = parseLiberty(SAMPLE_LIB);
    assert.equal(lib.name, "sky130_demo");
    const inv = lib.cells["INV_X1"]!;
    assert.equal(inv.pins["A"]!.capacitanceFf, 3);
    const tbl = inv.pins["Y"]!.timings[0]!.cellRise!;
    const delayMid = bilinearLookupNldm(tbl, 0.15, 0.03);
    assert.ok(delayMid > 0.04 && delayMid < 0.21, `Unexpected NLDM delay ${delayMid}`);

    const defTbl = DEFAULT_CLEANROOM_LIBERTY.cells["NAND2_X1"]!.pins["Y"]!.timings[0]!.cellRise!;
    assert.ok(bilinearLookupNldm(defTbl, 0.1, 10) > 0.05);
  });

  it("parses LEF/SDC and round-trips DEF and SPEF with Elmore delay extraction", () => {
    const lef = parseLef(SAMPLE_LEF);
    assert.equal(lef.databaseMicrons, 1000);
    assert.equal(lef.layers[0]!.pitchUm, 0.4);
    assert.deepEqual(lef.macros["INV_X1"]!.pins, ["A", "Y"]);

    const sdc = parseSdc(SAMPLE_SDC);
    assert.equal(sdc.clocks[0]!.periodNs, 4.0);
    assert.equal(sdc.clockUncertaintyNs, 0.08);
    assert.ok(exportSdc(sdc).includes("create_clock -name core_clk"));

    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const defText = exportDef(tapeout.placement, tapeout.routing);
    const parsedDef = parseDef(defText);
    assert.equal(parsedDef.designName, "alu4_reg");
    assert.equal(parsedDef.components.length, tapeout.placement.cells.length);

    const spefText = exportSpef(tapeout.routing, tapeout.placement);
    const parsedSpef = parseSpef(spefText);
    const firstNet = Object.values(parsedSpef.nets)[0]!;
    assert.ok(firstNet);
    assert.ok(computeSpefElmoreDelayNs(firstNet) >= 0);
  });

  it("runs Affine Set-Based PVT STA with positive algebraic CPPR credit", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const spef = parseSpef(exportSpef(tapeout.routing, tapeout.placement));
    const sdc = parseSdc(SAMPLE_SDC);

    const sta = runAffineSetBasedSta(tapeout.netlist, { sdc, spef });
    assert.ok(sta.endpointSlacks.length >= 5);
    assert.ok(sta.cpprCreditNs > 0, `Expected positive CPPR credit, got ${sta.cpprCreditNs}`);
    assert.ok(sta.wnsNs > sta.naiveWnsNs, "Affine CPPR slack must be strictly tighter than naive interval slack");
    assert.ok(sta.maxFreqMHz > 50 && sta.maxFreqMHz < 5000);
    assert.ok(sta.criticalPathNets.length >= 1);
  });

  it("contracts feasible (clockPeriodNs, vddV, utilization) intervals using HC4", () => {
    const feasible = contractEdaDesignSpace({
      logicDepth: 10,
      cellAreaUm2: 120,
      delayPerStageVNs: 0.22,
      switchCapPf: 8.0,
      maxPowerMw: 50.0,
      maxCoreAreaUm2: 240.0,
      clockPeriodRangeNs: [0.5, 5.0],
      vddRangeV: [1.0, 2.0],
      utilizationRange: [0.2, 0.9],
    });
    assert.equal(feasible.feasible, true);
    assert.ok(feasible.clockPeriodNs[0] >= 0.5 && feasible.clockPeriodNs[1] <= 5.0);
    assert.ok(feasible.utilization[0] >= 0.49, `Expected utilization lower bound >= 0.5, got ${feasible.utilization}`);

    const infeasible = contractEdaDesignSpace({
      logicDepth: 20,
      cellAreaUm2: 500,
      delayPerStageVNs: 0.3,
      switchCapPf: 10.0,
      maxPowerMw: 10.0,
      maxCoreAreaUm2: 200.0,
      clockPeriodRangeNs: [0.5, 2.0],
      vddRangeV: [1.2, 1.8],
      utilizationRange: [0.3, 0.8],
    });
    assert.equal(infeasible.feasible, false);
  });

  it("couples 4-state digital waveforms with SPEF RC parasitics into analog reachability tubes", () => {
    const tapeout = runRtlToGdsiiTapeout(ALU4_VERILOG, { verifyLec: false });
    const spef = parseSpef(exportSpef(tapeout.routing, tapeout.placement));
    const netNames = Object.keys(spef.nets).slice(0, 2);

    const wf = {
      timescale: "1ns",
      times: [0, 5, 10, 15, 20],
      signals: netNames.map((name) => ({
        name,
        width: 1,
        values: ["0", "1", "1", "0", "0"],
      })),
    };

    const cosim = runMixedSignalRcCoSim(wf, spef, { vddV: 1.8, substepsPerSample: 8, rcTolerancePct: 0.2 });
    assert.equal(cosim.analogTraces.length, netNames.length);
    for (const tr of cosim.analogTraces) {
      assert.equal(tr.vNom.length, cosim.timesNs.length);
      for (let i = 0; i < cosim.timesNs.length; i++) {
        assert.ok(tr.vMin[i]! <= tr.vNom[i]! + 1e-9);
        assert.ok(tr.vNom[i]! <= tr.vMax[i]! + 1e-9);
      }
    }
  });
});

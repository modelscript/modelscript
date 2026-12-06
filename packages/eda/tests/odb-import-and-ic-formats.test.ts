// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compareOdbAndIpc2581,
  compileToIPC2581,
  compileToODB,
  decodeOasis,
  encodeOasis,
  importOdbFromTar,
  lintSystemVerilog,
  parseIPC2581,
  parseSystemVerilog,
  parseUpf,
  serializeUpf,
  verifyUpfPowerIntent,
  type OasisLibrary,
  type PCBLayout,
} from "../src/index.js";

describe("Electrical & IC Formats: ODB++ Import/Parity, SystemVerilog, UPF, OASIS", () => {
  it("roundtrips ODB++ USTAR tar archive and verifies cross-format parity with IPC-2581", () => {
    const layout: PCBLayout = {
      traces: [
        { start: [10, 10], end: [20, 10], width: 0.25, layer: "TopCopper", net: "VCC" },
        { start: [20, 10], end: [20, 15], width: 0.25, layer: "BottomCopper", net: "GND" },
      ],
      pads: [
        {
          center: [10, 10],
          shape: "circle",
          width: 1.0,
          height: 1.0,
          drill: 0,
          layer: "TopCopper",
          net: "VCC",
          component: "R1",
        },
        {
          center: [20, 15],
          shape: "rect",
          width: 1.2,
          height: 0.8,
          drill: 0,
          layer: "BottomCopper",
          net: "GND",
          component: "C1",
        },
      ],
      vias: [{ center: [20, 10], drill: 0.3, annularRing: 0.15, net: "VCC" }],
      outline: {
        vertices: [
          [0, 0],
          [50, 0],
          [50, 40],
          [0, 40],
        ],
      },
      netlist: {
        nets: [
          {
            id: "VCC",
            pins: [
              { name: "R1.1", component: "R1", localName: "1" },
              { name: "C1.1", component: "C1", localName: "1" },
            ],
          },
        ],
        components: [
          {
            name: "R1",
            pins: ["1", "2"],
            placement: { footprint: "R_0603", layer: "TopCopper", x: 10, y: 10, angle: 0 },
          },
          {
            name: "C1",
            pins: ["1", "2"],
            placement: { footprint: "C_0603", layer: "BottomCopper", x: 20, y: 15, angle: 90 },
          },
        ],
        totalPins: 4,
        totalConnections: 1,
      },
    };

    const tarBytes = compileToODB(layout, { jobName: "demo_pcb" }).toTar();
    const odbImported = importOdbFromTar(tarBytes);
    assert.equal(odbImported.metadata.jobName, "demo_pcb");
    assert.equal(odbImported.layout.netlist.components.length, 2);
    assert.equal(odbImported.layout.traces.length, 2);
    assert.equal(odbImported.layout.pads.length, 3); // 2 pads + 1 via flash on top_copper

    const ipcXml = compileToIPC2581(layout, { assemblyName: "demo_pcb" });
    const ipcImported = parseIPC2581(ipcXml);

    const parity = compareOdbAndIpc2581(odbImported.layout, ipcImported.layout);
    assert.equal(parity.matches, true, `Differences: ${parity.differences.join("; ")}`);
  });

  it("parses SystemVerilog packages, interfaces, ANSI modules, SVA, and lints procedural blocks", () => {
    const sv = `
      package axi_pkg;
        typedef enum logic [1:0] { IDLE, BUSY, DONE } state_t;
        parameter int DATA_W = 32;
      endpackage

      interface axi_if;
        logic valid;
        logic ready;
        modport master (output valid, input ready);
        modport slave  (input valid, output ready);
      endinterface

      module fifo #(parameter int DEPTH = 8) (
        input  logic clk,
        input  logic rst_n,
        axi_if.slave bus,
        output logic full
      );
        import axi_pkg::*;
        always_ff @(posedge clk) begin
          full = 1'b0;
        end
        always_comb begin
          full <= 1'b1;
        end
        p_no_overflow: assert property (@(posedge clk) disable iff (!rst_n) !(bus.valid && full));
      endmodule
    `;

    const design = parseSystemVerilog(sv);
    assert.equal(design.packages.length, 1);
    assert.equal(design.packages[0]!.typedefs[0]!.name, "state_t");
    assert.equal(design.interfaces[0]!.modports.length, 2);
    assert.equal(design.modules[0]!.assertions.length, 1);
    assert.equal(design.modules[0]!.assertions[0]!.label, "p_no_overflow");

    const diags = lintSystemVerilog(design);
    assert.ok(diags.some((d) => d.code === "SV_BLOCKING_IN_FF"));
    assert.ok(diags.some((d) => d.code === "SV_NONBLOCKING_IN_COMB"));
    assert.ok(diags.some((d) => d.code === "SV_UNUSED_MODPORT" && d.message.includes("axi_if.master")));
  });

  it("parses/serializes UPF and flags missing isolation and level shifters on domain crossings", () => {
    const upf = `
      upf_version 2.1
      create_power_domain PD_AON -elements {u_ctrl}
      create_power_domain PD_CORE -elements {u_core}
      create_supply_port VDD_1V8 -domain PD_AON -direction in
      create_supply_port VDD_0V9 -domain PD_CORE -direction in
      create_supply_net VDD_AON -domain PD_AON
      create_supply_net VDD_CORE -domain PD_CORE
      create_supply_net VDD_SW -domain PD_CORE
      connect_supply_net VDD_AON -ports {VDD_1V8}
      connect_supply_net VDD_CORE -ports {VDD_0V9}
      set_domain_supply_net PD_AON -primary_power_net VDD_AON
      set_domain_supply_net PD_CORE -primary_power_net VDD_SW
      create_power_switch SW_CORE -domain PD_CORE -input_supply_port {in VDD_CORE} -output_supply_port {out VDD_SW} -control_port {sleep u_ctrl/sleep}
      add_power_state VDD_AON -state {ON 1.8}
      add_power_state VDD_SW -state {ON 0.9}
    `;

    const intent = parseUpf(upf);
    assert.equal(intent.domains.length, 2);
    assert.equal(intent.domains[1]!.switchable, true);

    const badVerify = verifyUpfPowerIntent(intent, [
      { sourceDomain: "PD_CORE", sinkDomain: "PD_AON", signal: "core_done" },
    ]);
    assert.equal(badVerify.valid, false);
    assert.ok(badVerify.issues.some((i) => i.code === "UPF_MISSING_ISOLATION"));
    assert.ok(badVerify.issues.some((i) => i.code === "UPF_MISSING_LEVEL_SHIFTER"));

    // Add isolation + level shifter and verify clean pass
    const fixed = parseUpf(
      serializeUpf(intent) +
        `\nset_isolation ISO_CORE -domain PD_CORE -applies_to outputs -clamp_value 0 -isolation_power_net VDD_AON\n` +
        `set_level_shifter LS_CORE -domain PD_CORE -applies_to outputs -rule low_to_high\n`,
    );
    fixed.domains[0]!.nominalVoltage = 1.8;
    fixed.domains[1]!.nominalVoltage = 0.9;
    const okVerify = verifyUpfPowerIntent(fixed, [
      { sourceDomain: "PD_CORE", sinkDomain: "PD_AON", signal: "core_done" },
    ]);
    assert.equal(okVerify.valid, true);
  });

  it("encodes and decodes SEMI P39 OASIS binary layout streams losslessly", () => {
    const lib: OasisLibrary = {
      version: "1.0",
      unit: 1000,
      cells: [
        {
          name: "INV_X1",
          placements: [],
          rectangles: [{ layer: 1, datatype: 0, x: -120, y: 40, width: 350, height: 800 }],
          polygons: [
            {
              layer: 2,
              datatype: 1,
              x: 0,
              y: 0,
              points: [
                [100, 0],
                [100, 200],
                [-100, 200],
              ],
            },
          ],
          paths: [
            {
              layer: 3,
              datatype: 0,
              halfWidth: 25,
              x: 10,
              y: 20,
              points: [
                [0, 0],
                [300, 0],
                [300, 150],
              ],
            },
          ],
          texts: [{ layer: 5, texttype: 0, x: 50, y: 60, text: "VDD" }],
        },
        {
          name: "TOP",
          placements: [{ cellName: "INV_X1", x: 1000, y: -500, angleDeg: 90, flipX: true }],
          rectangles: [],
          polygons: [],
          paths: [],
          texts: [],
        },
      ],
    };

    const bytes = encodeOasis(lib);
    const decoded = decodeOasis(bytes);
    assert.equal(decoded.version, "1.0");
    assert.equal(decoded.unit, 1000);
    assert.equal(decoded.cells.length, 2);
    assert.deepEqual(decoded.cells[0]!.rectangles[0], lib.cells[0]!.rectangles[0]);
    assert.deepEqual(decoded.cells[0]!.polygons[0], lib.cells[0]!.polygons[0]);
    assert.deepEqual(decoded.cells[0]!.paths[0], lib.cells[0]!.paths[0]);
    assert.deepEqual(decoded.cells[0]!.texts[0], lib.cells[0]!.texts[0]);
    assert.deepEqual(decoded.cells[1]!.placements[0], lib.cells[1]!.placements[0]);
  });
});

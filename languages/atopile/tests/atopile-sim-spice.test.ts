// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { buildAtopileSimSpice, parseAtopileSpiceValue } from "../src/sim-spice.js";

describe("@modelscript/atopile — SPICE & SI/PI Simulation Builder", () => {
  it("parses engineering and SPICE passive values accurately", () => {
    assert.strictEqual(parseAtopileSpiceValue("10k"), 10_000);
    assert.strictEqual(parseAtopileSpiceValue("10kohm"), 10_000);
    assert.strictEqual(parseAtopileSpiceValue("10kohm +/- 1%"), 10_000);
    assert.ok(Math.abs((parseAtopileSpiceValue("100nF") ?? 0) - 1e-7) < 1e-15);
    assert.ok(Math.abs((parseAtopileSpiceValue("4.7uH") ?? 0) - 4.7e-6) < 1e-15);
    assert.strictEqual(parseAtopileSpiceValue("4k7"), 4_700);
    assert.strictEqual(parseAtopileSpiceValue("2.2meg"), 2_200_000);
    assert.strictEqual(parseAtopileSpiceValue("100R"), 100);
  });

  it("lowers a passive RC low-pass filter into circuit mode with auto-injected step supply", () => {
    const src = `
module RCFilter:
    signal vcc_3v3
    signal vout
    signal gnd

    r1 = new Resistor
    c1 = new Capacitor
    r1.resistance = 1kohm +/- 1%
    c1.capacitance = 100nF

    vcc_3v3 ~> r1 ~> vout
    vout ~> c1 ~> gnd
`;

    const res = buildAtopileSimSpice(src);
    assert.strictEqual(res.mode, "circuit");
    assert.ok(res.stopTime > 0 && Number.isFinite(res.stopTime));
    assert.ok(res.tstep > 0 && res.tstep < res.stopTime);

    // Expect auto-injected 3.3V turn-on PULSE supply on vcc_3v3
    assert.match(res.spiceNetlist, /V_pwr_vcc_3v3 vcc_3v3 0 PULSE\(0 3\.3000e\+0/);
    assert.match(res.spiceNetlist, /r1 vcc_3v3 vout 1\.0000e\+3/);
    assert.match(res.spiceNetlist, /c1 vout 0 1\.0000e-7/);
    assert.match(res.spiceNetlist, /\.TRAN /);
    assert.match(res.spiceNetlist, /\.END$/);

    assert.ok(res.probeNodes.includes("vcc_3v3"));
    assert.ok(res.probeNodes.includes("vout"));
    assert.ok(res.probeBranches.includes("V_pwr_vcc_3v3"));
    assert.strictEqual(res.variableMetadata["V(vout)"]?.unit, "V");
    assert.strictEqual(res.variableMetadata["I(V_pwr_vcc_3v3)"]?.unit, "A");
  });

  it("lowers a resistive voltage divider with inferred 5V rail and sensible defaults", () => {
    const src = `
module VoltageDivider:
    signal vcc_5v
    signal vmid
    signal gnd

    r_top = new Resistor
    r_bot = new Resistor
    r_top.resistance = 10kohm
    # r_bot intentionally omits resistance to verify default 1kOhm fallback

    vcc_5v ~> r_top ~> vmid
    vmid ~> r_bot ~> gnd
`;

    const res = buildAtopileSimSpice(src, { stopTime: 200e-6, tstep: 1e-6 });
    assert.strictEqual(res.mode, "circuit");
    assert.strictEqual(res.stopTime, 200e-6);
    assert.strictEqual(res.tstep, 1e-6);
    assert.match(res.spiceNetlist, /V_pwr_vcc_5v vcc_5v 0 PULSE\(0 5\.0000e\+0/);
    assert.match(res.spiceNetlist, /r_top vcc_5v vmid 1\.0000e\+4/);
    assert.match(res.spiceNetlist, /r_bot vmid 0 1\.0000e\+3/);
    assert.ok(res.probeNodes.includes("vmid"));
  });

  it("lowers an RLC filter with an explicit VoltageSource without duplicating the rail source", () => {
    const src = `
module RLCFilter:
    signal vin
    signal n1
    signal vout
    signal gnd

    v1 = new VoltageSource
    r1 = new Resistor
    l1 = new Inductor
    c1 = new Capacitor
    v1.voltage = 5V
    r1.resistance = 50ohm
    l1.inductance = 4.7uH
    c1.capacitance = 100nF

    v1.p1 ~ vin
    v1.p2 ~ gnd
    vin ~> r1 ~> n1
    n1 ~> l1 ~> vout
    vout ~> c1 ~> gnd
`;

    const res = buildAtopileSimSpice(src);
    assert.strictEqual(res.mode, "circuit");
    assert.match(res.spiceNetlist, /v1 vin 0 PULSE\(0 5\.0000e\+0/);
    assert.ok(!res.spiceNetlist.includes("V_pwr_vin"), "should not inject duplicate V_pwr_vin");
    assert.match(res.spiceNetlist, /l1 n1 vout 4\.7000e-6/);
    assert.ok(res.probeBranches.includes("v1"));
  });

  it("synthesizes an SI/PI RLGC pi-ladder and PDN testbench for a multi-IC interconnect board", () => {
    const src = `
component CPU6502:
    pin vcc
    pin gnd
    pin phi2
    pin a0
    pin d0
    pin rw

component SRAM32K:
    pin vcc
    pin gnd
    pin a0
    pin d0
    pin we
    pin cs

component VIC_II:
    pin vcc
    pin gnd
    pin phi2
    pin a0
    pin d0
    pin irq

module Retro64Board:
    signal vcc_5v
    signal gnd
    signal clk_phi2
    signal addr_a0
    signal data_d0
    signal rw_n

    u_cpu = new CPU6502
    u_ram = new SRAM32K
    u_vic = new VIC_II
    c_decap = new Capacitor
    c_decap.capacitance = 100nF

    u_cpu.vcc ~ vcc_5v
    u_ram.vcc ~ vcc_5v
    u_vic.vcc ~ vcc_5v
    u_cpu.gnd ~ gnd
    u_ram.gnd ~ gnd
    u_vic.gnd ~ gnd
    c_decap.p1 ~ vcc_5v
    c_decap.p2 ~ gnd

    u_cpu.phi2 ~ clk_phi2
    u_vic.phi2 ~ clk_phi2
    u_cpu.a0 ~ addr_a0
    u_ram.a0 ~ addr_a0
    u_vic.a0 ~ addr_a0
    u_cpu.d0 ~ data_d0
    u_ram.d0 ~ data_d0
    u_vic.d0 ~ data_d0
    u_cpu.rw ~ rw_n
    u_ram.we ~ rw_n
`;

    const res = buildAtopileSimSpice(src);
    assert.strictEqual(res.mode, "si-pi");
    assert.ok(res.stopTime > 0 && res.stopTime <= 200e-9);
    assert.ok(res.tstep > 0 && res.tstep < res.stopTime);

    // Clock signal should be prioritized and modeled with RLGC pi-ladder
    assert.ok(res.probeNodes.includes("clk_phi2_near"));
    assert.ok(res.probeNodes.includes("clk_phi2_far"));
    assert.match(res.spiceNetlist, /V_drv_clk_phi2 clk_phi2_src 0 PULSE\(/);
    assert.match(res.spiceNetlist, /R_src_clk_phi2 clk_phi2_src clk_phi2_near/);
    assert.match(res.spiceNetlist, /L_tr_clk_phi2_1 /);
    assert.match(res.spiceNetlist, /C_load_clk_phi2 clk_phi2_far 0/);

    // Power rail should have PDN droop model (5V DC + R/L + decap + pulsed load current)
    assert.ok(res.probeNodes.includes("vcc_5v_rail"));
    assert.ok(res.probeBranches.includes("V_pwr_vcc_5v"));
    assert.match(res.spiceNetlist, /V_pwr_vcc_5v vcc_5v_vrm 0 DC 5\.0000e\+0/);
    assert.match(res.spiceNetlist, /I_load_vcc_5v vcc_5v_rail 0 PULSE\(/);
    assert.strictEqual(res.variableMetadata["V(vcc_5v_rail)"]?.unit, "V");
    assert.strictEqual(res.variableMetadata["I(V_pwr_vcc_5v)"]?.unit, "A");
    assert.match(res.spiceNetlist, /\.TRAN /);
    assert.match(res.spiceNetlist, /\.END$/);
  });

  it("supports multi-file projectFiles elaboration and fallback for empty modules", () => {
    const subModule = `
module LowPassStage:
    signal vin
    signal vout
    signal gnd
    r1 = new Resistor
    c1 = new Capacitor
    r1.resistance = 2.2kohm
    c1.capacitance = 47nF
    vin ~> r1 ~> vout
    vout ~> c1 ~> gnd
`;
    const topModule = `
from "stage.ato" import LowPassStage

module TopBoard:
    signal vcc
    signal out
    signal gnd
    stage1 = new LowPassStage
    stage1.vin ~ vcc
    stage1.vout ~ out
    stage1.gnd ~ gnd
`;

    const res = buildAtopileSimSpice(topModule, {
      activeFileName: "top.ato",
      projectFiles: {
        "top.ato": topModule,
        "stage.ato": subModule,
      },
    });
    assert.strictEqual(res.mode, "circuit");
    assert.match(res.spiceNetlist, /stage1_r1 /);
    assert.match(res.spiceNetlist, /stage1_c1 /);
    assert.ok(res.probeNodes.includes("out"));

    // Empty module fallback still produces a valid SPICE netlist
    const emptyRes = buildAtopileSimSpice("module Empty:\n    pass\n");
    assert.strictEqual(emptyRes.mode, "si-pi");
    assert.ok(emptyRes.probeNodes.includes("ref_near"));
    assert.ok(emptyRes.probeNodes.includes("ref_far"));
    assert.match(emptyRes.spiceNetlist, /\.END$/);
  });
});

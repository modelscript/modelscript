// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { VERIFIED_HARDWARE_BLOCKS, getHardwareBlock, searchHardwareBlocks } from "../src/blocks.js";
import { lintAtopile } from "../src/lints/index.js";
import { elaborateAtopile } from "../src/netlist.js";
import { parseAtopile } from "../src/parser/atopile-parser.js";
import { compileAtopileToPcb } from "../src/pcb-compile.js";

describe("@modelscript/atopile — Verified Hardware Blocks & Code-to-PCB Pipeline", () => {
  it("provides 9 verified hardware blocks and supports getHardwareBlock & searchHardwareBlocks", () => {
    assert.equal(VERIFIED_HARDWARE_BLOCKS.length, 9);

    const expectedIds = [
      "usb_c_power_5v",
      "ldo_3v3_ams1117",
      "buck_5v_to_3v3",
      "mcu_esp32_s3_core",
      "mcu_rp2040_core",
      "i2c_pullups",
      "status_led",
      "can_transceiver_mcp2551",
      "swd_debug_header",
    ];
    for (const id of expectedIds) {
      const block = getHardwareBlock(id);
      assert.ok(block, `Expected hardware block '${id}' to exist`);
      assert.equal(block.id, id);
      assert.ok(block.atoSource.length > 0);
      assert.ok(Object.keys(block.defaultFootprints).length > 0);
      assert.ok(Object.keys(block.electricalSpecs).length > 0);
    }

    assert.equal(getHardwareBlock("nonexistent_block_id"), undefined);

    const powerBlocks = searchHardwareBlocks("", "power");
    assert.equal(powerBlocks.length, 3);

    const rp2040Results = searchHardwareBlocks("rp2040");
    assert.equal(rp2040Results.length, 1);
    assert.equal(rp2040Results[0]?.id, "mcu_rp2040_core");

    const canResults = searchHardwareBlocks("120ohm", "interface");
    assert.equal(canResults.length, 1);
    assert.equal(canResults[0]?.id, "can_transceiver_mcp2551");

    const ledResults = searchHardwareBlocks("led", "indicator");
    assert.equal(ledResults.length, 1);
    assert.equal(ledResults[0]?.id, "status_led");

    const debugResults = searchHardwareBlocks("swd", "debug");
    assert.equal(debugResults.length, 1);
    assert.equal(debugResults[0]?.id, "swd_debug_header");
  });

  it("parses, elaborates, places, autoroutes, and runs DRC on every verified hardware block", () => {
    for (const block of VERIFIED_HARDWARE_BLOCKS) {
      const parsed = parseAtopile(block.atoSource);
      assert.equal(parsed.diagnostics.length, 0, `${block.id} failed parsing: ${JSON.stringify(parsed.diagnostics)}`);

      const lintDiags = lintAtopile(parsed);
      assert.equal(lintDiags.length, 0, `${block.id} failed lint: ${JSON.stringify(lintDiags)}`);

      const elab = elaborateAtopile(parsed);
      assert.ok(elab.components.length > 0, `${block.id} produced no components`);
      assert.ok(elab.netlist.nets.length > 0, `${block.id} produced no nets`);

      const result = compileAtopileToPcb(block.atoSource, { seed: 42 });

      assert.ok(result.layout.outline !== null, `${block.id} missing board outline`);
      assert.equal(result.layout.outline.vertices.length, 4, `${block.id} expected rectangular outline`);
      assert.ok(result.layout.pads.length > 0, `${block.id} missing pads`);
      assert.ok(result.layout.traces.length > 0, `${block.id} missing routed traces`);
      assert.ok(result.routeReport !== undefined, `${block.id} missing routeReport`);
      assert.ok(result.routeReport.routedNets.length > 0, `${block.id} had zero routed nets`);
      assert.equal(result.placementReport.overlapCount, 0, `${block.id} had component overlaps`);
      assert.equal(result.placementReport.outOfBoundsCount, 0, `${block.id} had out-of-bounds components`);
      assert.ok(result.drcReport.totalChecks > 0, `${block.id} DRC ran zero checks`);

      const drcErrors = result.drcReport.violations.filter((v) => v.severity === "error");
      assert.equal(drcErrors.length, 0, `${block.id} had DRC errors: ${JSON.stringify(drcErrors)}`);

      for (const [refDes, expectedFp] of Object.entries(block.defaultFootprints)) {
        const bomEntry = result.layout.bom?.[refDes];
        assert.ok(bomEntry, `${block.id} missing BOM entry for ${refDes}`);
        assert.equal(bomEntry.footprint, expectedFp);
        assert.ok(
          bomEntry.bodySizeMm && bomEntry.bodySizeMm[0] > 0 && bomEntry.bodySizeMm[1] > 0,
          `${block.id} missing bodySizeMm for ${refDes}`,
        );
      }
    }
  });

  it("compiles a custom multi-module .ato project end-to-end into a placed, routed, and DRC-checked PCBLayout", () => {
    const subModule = parseAtopile(`
module RcLowPass:
    signal vin
    signal vout
    signal gnd
    r_filt = new Resistor
    c_filt = new Capacitor
    r_filt.resistance = 1kohm +/- 1%
    r_filt.footprint = "0603"
    c_filt.capacitance = 100nF +/- 10%
    c_filt.footprint = "0603"
    vin ~> r_filt ~> vout
    vout ~> c_filt ~> gnd
`);

    const topSource = `
component OpAmpSOIC8:
    pin out_a
    pin in_neg_a
    pin in_pos_a
    pin vss
    pin in_pos_b
    pin in_neg_b
    pin out_b
    pin vcc

component Header4PinIO:
    pin vcc
    pin gnd
    pin sig_in
    pin sig_out

module SensorFrontendBoard:
    signal vcc_3v3
    signal gnd
    signal sig_raw
    signal sig_filtered
    signal sig_buffered

    j_io = new Header4PinIO
    u_amp = new OpAmpSOIC8
    lpf = new RcLowPass
    r_fb = new Resistor
    c_dec = new Capacitor

    j_io.footprint = "PinHeader_1x04"
    u_amp.footprint = "SOIC-8"
    r_fb.resistance = 10kohm +/- 1%
    r_fb.footprint = "0603"
    c_dec.capacitance = 100nF +/- 10%
    c_dec.footprint = "0402"

    j_io.vcc ~ vcc_3v3
    j_io.gnd ~ gnd
    j_io.sig_in ~ sig_raw
    j_io.sig_out ~ sig_buffered

    sig_raw ~ lpf.vin
    sig_filtered ~ lpf.vout
    gnd ~ lpf.gnd

    u_amp.vcc ~ vcc_3v3
    u_amp.vss ~ gnd
    u_amp.in_pos_a ~ sig_filtered
    u_amp.in_neg_a ~ sig_buffered
    u_amp.out_a ~ sig_buffered

    vcc_3v3 ~> c_dec ~> gnd
    sig_buffered ~> r_fb ~> u_amp.in_neg_a
`;

    const result = compileAtopileToPcb(topSource, {
      importedFiles: { "rc_lowpass.ato": subModule },
      boardWidthMm: 45,
      boardHeightMm: 35,
      edgeMarginMm: 3,
      seed: 123,
    });

    assert.equal(result.elaboration.entryModule, "SensorFrontendBoard");
    assert.deepEqual(result.layout.outline?.vertices, [
      [0, 0],
      [45, 0],
      [45, 35],
      [0, 35],
    ]);

    assert.ok(result.layout.netlist.components.length >= 6);
    assert.ok(result.layout.pads.length >= 18);
    assert.ok(result.layout.traces.length > 0);
    assert.equal(result.placementReport.overlapCount, 0);
    assert.equal(result.placementReport.outOfBoundsCount, 0);
    assert.ok(result.routeReport !== undefined);
    assert.ok(result.routeReport.routedNets.length >= 3);
    assert.ok(result.drcReport.totalChecks > 0);

    const drcErrors = result.drcReport.violations.filter((v) => v.severity === "error");
    assert.equal(drcErrors.length, 0, `Expected zero DRC errors, got: ${JSON.stringify(drcErrors)}`);

    // Verify autoroute: false skips routing while still running placement and DRC
    const unrouted = compileAtopileToPcb(topSource, {
      importedFiles: { "rc_lowpass.ato": subModule },
      autoroute: false,
      seed: 123,
    });
    assert.equal(unrouted.routeReport, undefined);
    assert.equal(unrouted.layout.traces.length, 0);
    assert.ok(unrouted.layout.pads.length >= 18);
    assert.ok(unrouted.drcReport.totalChecks > 0);
  });
});

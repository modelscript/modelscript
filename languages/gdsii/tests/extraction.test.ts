// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractGdsiiDistributedRC,
  extractGdsiiMosfets,
  extractGdsiiNets,
  gdsiiNetlistToDae,
  gdsiiToSpiceNetlist,
  lowerGdsiiNetlistToDae,
} from "../src/dae/extraction.js";
import { parseGdsiiAscii } from "../src/parser/gdt-parser.js";

/**
 * CMOS Inverter layout (1 DB unit = 1 nm = 1e-3 um) with:
 * - NWELL covering PMOS region
 * - PMOS ACTIVE (W = 1.2 um) & NMOS ACTIVE (W = 0.6 um)
 * - POLY gate crossing both (L = 0.2 um) + gate contact tab
 * - CONTACT cuts to VDD, VSS, IN, OUT
 * - METAL1 rails/routing with TEXT labels: VDD, VSS, IN, OUT
 * - Two parallel METAL1 lines (SIG_A, SIG_B) separated by 0.3 um for lateral Cc
 */
const CMOS_INVERTER_GDS = `
HEADER 600
BGNLIB
LIBNAME CMOS_INV_LIB
UNITS 1e-3 1e-9

BGNSTR
STRNAME INV_TOP
  # NWELL (layer 1) covering PMOS
  BOUNDARY
  LAYER 1
  DATATYPE 0
  XY 500: 2600  4500: 2600  4500: 4600  500: 4600  500: 2600
  ENDEL

  # PMOS ACTIVE (layer 2): x=[1.0..4.0] um, y=[3.0..4.2] um (W = 1.2 um)
  BOUNDARY
  LAYER 2
  DATATYPE 0
  XY 1000: 3000  4000: 3000  4000: 4200  1000: 4200  1000: 3000
  ENDEL

  # NMOS ACTIVE (layer 2): x=[1.0..4.0] um, y=[0.8..1.4] um (W = 0.6 um)
  BOUNDARY
  LAYER 2
  DATATYPE 0
  XY 1000: 800  4000: 800  4000: 1400  1000: 1400  1000: 800
  ENDEL

  # POLY gate stripe (layer 3): x=[2.3..2.5] um (L = 0.2 um), y=[0.6..4.4] um
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 2300: 600  2500: 600  2500: 4400  2300: 4400  2300: 600
  ENDEL

  # POLY gate landing tab for IN contact
  BOUNDARY
  LAYER 3
  DATATYPE 0
  XY 1800: 2000  2300: 2000  2300: 2400  1800: 2400  1800: 2000
  ENDEL

  # CONTACT (layer 4): PMOS Source -> VDD
  BOUNDARY
  LAYER 4
  DATATYPE 0
  XY 1200: 3400  1500: 3400  1500: 3800  1200: 3800  1200: 3400
  ENDEL

  # CONTACT (layer 4): PMOS Drain -> OUT
  BOUNDARY
  LAYER 4
  DATATYPE 0
  XY 3400: 3400  3700: 3400  3700: 3800  3400: 3800  3400: 3400
  ENDEL

  # CONTACT (layer 4): NMOS Source -> VSS
  BOUNDARY
  LAYER 4
  DATATYPE 0
  XY 1200: 950  1500: 950  1500: 1250  1200: 1250  1200: 950
  ENDEL

  # CONTACT (layer 4): NMOS Drain -> OUT
  BOUNDARY
  LAYER 4
  DATATYPE 0
  XY 3400: 950  3700: 950  3700: 1250  3400: 1250  3400: 950
  ENDEL

  # CONTACT (layer 4): POLY Gate -> IN
  BOUNDARY
  LAYER 4
  DATATYPE 0
  XY 1900: 2050  2200: 2050  2200: 2350  1900: 2350  1900: 2050
  ENDEL

  # METAL1 (layer 5): VDD top rail + vertical strap
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 500: 4400  4500: 4400  4500: 4800  500: 4800  500: 4400
  ENDEL
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 1100: 3300  1600: 3300  1600: 4400  1100: 4400  1100: 3300
  ENDEL

  # METAL1 (layer 5): VSS bottom rail + vertical strap
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 500: 200  4500: 200  4500: 600  500: 600  500: 200
  ENDEL
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 1100: 600  1600: 600  1600: 1300  1100: 1300  1100: 600
  ENDEL

  # METAL1 (layer 5): IN pad
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 1000: 2000  2250: 2000  2250: 2400  1000: 2400  1000: 2000
  ENDEL

  # METAL1 (layer 5): OUT vertical bus connecting PMOS and NMOS drains
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 3300: 900  3800: 900  3800: 3900  3300: 3900  3300: 900
  ENDEL

  # Two parallel METAL1 lines for lateral coupling capacitance (spacing = 0.3 um, L_overlap = 3.0 um)
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 7000: 1000  7400: 1000  7400: 4000  7000: 4000  7000: 1000
  ENDEL
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 7700: 1000  8100: 1000  8100: 4000  7700: 4000  7700: 1000
  ENDEL

  # TEXT labels on METAL1
  TEXT
  LAYER 5
  TEXTTYPE 0
  XY 1000: 4600
  STRING "VDD"
  ENDEL
  TEXT
  LAYER 5
  TEXTTYPE 0
  XY 1000: 400
  STRING "VSS"
  ENDEL
  TEXT
  LAYER 5
  TEXTTYPE 0
  XY 1500: 2200
  STRING "IN"
  ENDEL
  TEXT
  LAYER 5
  TEXTTYPE 0
  XY 3550: 2200
  STRING "OUT"
  ENDEL
  TEXT
  LAYER 5
  TEXTTYPE 0
  XY 7200: 2500
  STRING "SIG_A"
  ENDEL
  TEXT
  LAYER 5
  TEXTTYPE 0
  XY 7900: 2500
  STRING "SIG_B"
  ENDEL
ENDSTR
ENDLIB
`;

describe("GDSII Net Connectivity, Distributed RC, MOSFET Extraction, SPICE & DAE Lowering", () => {
  it("extracts nets with TEXT label binding and splits ACTIVE at POLY gates", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);
    const netlist = extractGdsiiNets(lib);

    assert.equal(netlist.topStructure, "INV_TOP");
    assert.equal(netlist.nets.length, 6);

    const netNames = new Set(netlist.nets.map((n) => n.name));
    for (const expected of ["VDD", "VSS", "IN", "OUT", "SIG_A", "SIG_B"]) {
      assert.ok(netNames.has(expected), `Missing expected net '${expected}'`);
    }

    // Ensure ACTIVE regions on left/right of POLY are NOT shorted across the gate
    assert.notEqual(netlist.nets.find((n) => n.name === "VDD")?.id, netlist.nets.find((n) => n.name === "OUT")?.id);
    assert.notEqual(netlist.nets.find((n) => n.name === "VSS")?.id, netlist.nets.find((n) => n.name === "OUT")?.id);
  });

  it("extracts 1 PMOS and 1 NMOS with expected W/L dimensions and terminal nets", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);
    const mosfets = extractGdsiiMosfets(lib);

    assert.equal(mosfets.length, 2);
    const pmos = mosfets.find((m) => m.type === "PMOS");
    const nmos = mosfets.find((m) => m.type === "NMOS");
    assert.ok(pmos, "Expected 1 PMOS transistor");
    assert.ok(nmos, "Expected 1 NMOS transistor");

    assert.ok(Math.abs(pmos.widthUm - 1.2) < 1e-6, `Expected PMOS W=1.2um, got ${pmos.widthUm}`);
    assert.ok(Math.abs(pmos.lengthUm - 0.2) < 1e-6, `Expected PMOS L=0.2um, got ${pmos.lengthUm}`);
    assert.equal(pmos.gateNet, "IN");
    assert.equal(pmos.sourceNet, "VDD");
    assert.equal(pmos.drainNet, "OUT");
    assert.equal(pmos.bulkNet, "VDD");

    assert.ok(Math.abs(nmos.widthUm - 0.6) < 1e-6, `Expected NMOS W=0.6um, got ${nmos.widthUm}`);
    assert.ok(Math.abs(nmos.lengthUm - 0.2) < 1e-6, `Expected NMOS L=0.2um, got ${nmos.lengthUm}`);
    assert.equal(nmos.gateNet, "IN");
    assert.equal(nmos.sourceNet, "VSS");
    assert.equal(nmos.drainNet, "OUT");
    assert.equal(nmos.bulkNet, "VSS");
  });

  it("computes positive distributed RC segments, Elmore delays, and lateral coupling Cc", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);
    const rc = extractGdsiiDistributedRC(lib);

    assert.ok(rc.segments.length >= 6);
    assert.ok(rc.segments.some((s) => s.kind === "via"));
    assert.ok(rc.segments.some((s) => s.kind === "wire"));

    for (const seg of rc.segments) {
      assert.ok(seg.resistanceOhm > 0);
      assert.ok(seg.capacitanceF > 0);
    }

    for (const net of rc.nets) {
      assert.ok(net.totalResistanceOhm > 0);
      assert.ok(net.groundCapacitanceF > 0);
      assert.ok(net.elmoreDelaySec > 0);
    }

    // Verify lateral coupling between parallel METAL1 lines SIG_A and SIG_B
    const sigCoupling = rc.couplingCaps.find(
      (c) => (c.netA === "SIG_A" && c.netB === "SIG_B") || (c.netA === "SIG_B" && c.netB === "SIG_A"),
    );
    assert.ok(sigCoupling, "Expected lateral coupling capacitor between SIG_A and SIG_B");
    assert.ok(Math.abs(sigCoupling.overlapLengthUm - 3.0) < 1e-6);
    assert.ok(Math.abs(sigCoupling.spacingUm - 0.3) < 1e-6);
    const expectedCc = 3.9 * 8.854187817e-12 * ((0.4 * 3.0) / 0.3) * 1e-6;
    assert.ok(Math.abs(sigCoupling.capacitanceF - expectedCc) < 1e-20);
  });

  it("generates a valid SPICE netlist with MOSFETs, R, C, Cc, and .model cards", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);
    const spice = gdsiiToSpiceNetlist(lib);

    assert.ok(spice.includes("* GDSII Extracted Netlist: INV_TOP"));
    assert.ok(spice.includes("OUT IN VDD VDD PMOS W=1.2u L=0.2u"));
    assert.ok(spice.includes("OUT IN VSS VSS NMOS W=0.6u L=0.2u"));
    assert.ok(spice.includes("R1 "));
    assert.ok(spice.includes("C1 "));
    assert.match(spice, /Cc\d+ SIG_A SIG_B/);
    assert.ok(spice.includes(".model NMOS NMOS LEVEL=1"));
    assert.ok(spice.includes(".model PMOS PMOS LEVEL=1"));
    assert.ok(spice.trimEnd().endsWith(".end"));
  });

  it("lowers netlist RC pi-network ODEs, coupling currents, and Level-1 MOSFETs into DAEBuilder", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);
    const dae = gdsiiNetlistToDae(lib, { modelName: "CmosInverter" });

    assert.ok(dae.varCount > 10, `Expected >10 DAE variables, got ${dae.varCount}`);
    assert.ok(dae.eqCount > 6, `Expected >6 DAE equations, got ${dae.eqCount}`);

    // Verify lowerGdsiiNetlistToDae returns consistent counts on a fresh builder
    const dae2 = gdsiiNetlistToDae(lib);
    const res = lowerGdsiiNetlistToDae(dae2, lib);
    assert.ok(res.variableCount > 0);
    assert.ok(res.equationCount > 0);

    // Ensure DAE expressions print cleanly through printArenaDAE
    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("der(V_OUT)"));
    assert.ok(printed.includes("der(V_SIG_A - V_SIG_B)"));
    assert.ok(printed.includes("I_M1 ="));
    assert.ok(printed.includes("I_M2 ="));
  });

  it("handles SREF hierarchy, VIA1->METAL2 connectivity, and unlabeled net naming", () => {
    const hierGds = `
HEADER 600
BGNLIB
LIBNAME HIER_VIA_TEST
UNITS 1e-3 1e-9

BGNSTR
STRNAME M1_M2_STACK
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 0  1000: 0  1000: 500  0: 500  0: 0
  ENDEL
  BOUNDARY
  LAYER 6
  DATATYPE 0
  XY 250: 100  750: 100  750: 400  250: 400  250: 100
  ENDEL
  BOUNDARY
  LAYER 7
  DATATYPE 0
  XY 200: 0  2000: 0  2000: 500  200: 500  200: 0
  ENDEL
ENDSTR

BGNSTR
STRNAME TOP
  SREF
  SNAME M1_M2_STACK
  XY 0: 0
  ENDEL
ENDSTR
ENDLIB
`;
    const lib = parseGdsiiAscii(hierGds);
    const netlist = extractGdsiiNets(lib);

    assert.equal(netlist.nets.length, 1);
    assert.equal(netlist.nets[0]!.name, "net_0");
    assert.deepEqual(netlist.nets[0]!.layers, [5, 6, 7]);
  });
});

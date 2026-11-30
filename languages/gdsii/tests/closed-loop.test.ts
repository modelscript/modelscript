// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runGdsiiClosedLoopAnalysis, simulateGdsiiInverterTransient } from "../src/dae/closed-loop.js";
import { parseGdsiiAscii } from "../src/parser/gdt-parser.js";

/**
 * CMOS Inverter layout (1 DB unit = 1 nm = 1e-3 um) with:
 * - NWELL covering PMOS region
 * - PMOS ACTIVE (W = 1.2 um) & NMOS ACTIVE (W = 0.6 um)
 * - POLY gate crossing both (L = 0.2 um) + gate contact tab
 * - CONTACT cuts to VDD, VSS, IN, OUT
 * - METAL1 rails/routing with TEXT labels: VDD, VSS, IN, OUT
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
ENDSTR
ENDLIB
`;

describe("GDSII Closed-Loop Power / IR-Drop / Delay Back-Annotation & Inverter Transient", () => {
  it("scales dynamic power, IR drop, and back-annotated Elmore delays monotonically with toggle rate", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);

    const low = runGdsiiClosedLoopAnalysis(lib, {
      IN: { toggleRate: 0.1 },
      OUT: { toggleRate: 0.1 },
    });
    const high = runGdsiiClosedLoopAnalysis(lib, {
      IN: { toggleRate: 0.9 },
      OUT: { toggleRate: 0.9 },
    });

    assert.ok(low.totalDynamicPowerW > 0, "Expected positive low-activity dynamic power");
    assert.ok(high.totalDynamicPowerW > low.totalDynamicPowerW, "Expected higher dynamic power at 0.9 vs 0.1");

    // 9x toggle rate => 9x dynamic power
    const powerRatio = high.totalDynamicPowerW / low.totalDynamicPowerW;
    assert.ok(Math.abs(powerRatio - 9) < 1e-6, `Expected 9x power ratio, got ${powerRatio}`);

    assert.ok(low.irDrop.converged);
    assert.ok(high.irDrop.converged);
    assert.ok(low.irDrop.maxIrDropVolts > 0, "Expected positive IR drop at low toggle rate");
    assert.ok(
      high.irDrop.maxIrDropVolts > low.irDrop.maxIrDropVolts,
      `Expected larger IR drop (${high.irDrop.maxIrDropVolts} > ${low.irDrop.maxIrDropVolts})`,
    );

    const lowOutDelay = low.backAnnotatedDelaysPs["OUT"];
    const highOutDelay = high.backAnnotatedDelaysPs["OUT"];
    const nomOutDelay = low.nominalDelaysPs["OUT"];
    assert.ok(lowOutDelay !== undefined && highOutDelay !== undefined && nomOutDelay !== undefined);
    assert.ok(lowOutDelay > nomOutDelay, "Expected droop-derated delay > nominal delay");
    assert.ok(
      highOutDelay > lowOutDelay,
      `Expected larger back-annotated delay at higher toggle rate (${highOutDelay} > ${lowOutDelay})`,
    );

    const lowInPower = low.perNetPowerW["IN"] ?? 0;
    const highInPower = high.perNetPowerW["IN"] ?? 0;
    assert.ok(highInPower > lowInPower);
    assert.ok((high.perNetVoltageVolts["OUT"] ?? 1.8) < (low.perNetVoltageVolts["OUT"] ?? 1.8));
  });

  it("simulates CMOS inverter transient waveform with 0->1.8V->0V input and positive t_pHL / t_pLH", () => {
    const lib = parseGdsiiAscii(CMOS_INVERTER_GDS);
    const res = simulateGdsiiInverterTransient(lib);

    assert.equal(res.mosfetCount, 2);
    assert.ok(res.cLoadF > 0, `Expected positive cLoadF, got ${res.cLoadF}`);
    assert.ok(res.rOutOhm > 0, `Expected positive rOutOhm, got ${res.rOutOhm}`);
    assert.ok(res.timesSec.length > 20);
    assert.equal(res.vIn.length, res.timesSec.length);
    assert.equal(res.vOut.length, res.timesSec.length);

    // Initial state: vIn = 0V -> vOut ~ 1.8V
    assert.ok(res.vOut[0]! > 1.7, `Expected initial vOut ~ 1.8V, got ${res.vOut[0]}`);

    // Mid-simulation when vIn reaches 1.8V -> vOut discharges below 0.2V
    const midIdx = Math.floor(res.vOut.length * 0.45);
    assert.ok(res.vIn[midIdx]! > 1.7, `Expected mid vIn ~ 1.8V, got ${res.vIn[midIdx]}`);
    assert.ok(res.vOut[midIdx]! < 0.2, `Expected mid vOut < 0.2V when vIn=1.8V, got ${res.vOut[midIdx]}`);

    // End of simulation when vIn returns to 0V -> vOut charges back > 1.6V
    const endIdx = res.vOut.length - 1;
    assert.ok(res.vIn[endIdx]! < 0.1, `Expected final vIn ~ 0V, got ${res.vIn[endIdx]}`);
    assert.ok(res.vOut[endIdx]! > 1.6, `Expected final vOut > 1.6V, got ${res.vOut[endIdx]}`);

    assert.ok(
      Number.isFinite(res.propagationDelayHLPs) && res.propagationDelayHLPs > 0,
      `Expected positive finite t_pHL, got ${res.propagationDelayHLPs}`,
    );
    assert.ok(
      Number.isFinite(res.propagationDelayLHPs) && res.propagationDelayLHPs > 0,
      `Expected positive finite t_pLH, got ${res.propagationDelayLHPs}`,
    );

    assert.ok(res.spiceNetlist.includes("PMOS"));
    assert.ok(res.spiceNetlist.includes("NMOS"));
    assert.ok(res.spiceNetlist.trimEnd().endsWith(".end"));
  });

  it("uses realistic fallback defaults when layout omits an output trace", () => {
    const emptyLib = parseGdsiiAscii(`
HEADER 600
BGNLIB
LIBNAME EMPTY_LIB
UNITS 1e-3 1e-9
BGNSTR
STRNAME EMPTY_TOP
  BOUNDARY
  LAYER 5
  DATATYPE 0
  XY 0: 0  1000: 0  1000: 500  0: 500  0: 0
  ENDEL
ENDSTR
ENDLIB
`);
    const res = simulateGdsiiInverterTransient(emptyLib);
    assert.equal(res.mosfetCount, 0);
    assert.ok(res.cLoadF > 0);
    assert.ok(res.rOutOhm > 0);
    assert.ok(res.propagationDelayHLPs > 0);
    assert.ok(res.propagationDelayLHPs > 0);
    assert.ok(res.vOut[res.vOut.length - 1]! > 1.6);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  encodeArinc429Word,
  extractArinc429SignalUnits,
  formatArinc429Hex,
  validateArinc429,
  verifyArinc429Formal,
} from "../src/index.js";

describe("ARINC 429 Formal Verifier (KnownBitsValue + Bit Fields + SI Units)", () => {
  it("flags invalid octal labels outside 000..377 (ARINC429_LABEL_INVALID)", () => {
    const src = `
BUS LABEL_CHECK
RATE HIGH
LABEL 888 BAD_DIGIT ENCODING BNR
LABEL 400 OUT_OF_RANGE ENCODING BNR
LABEL 000 ZERO_LABEL ENCODING DISCRETE SDI 0 UNITS bits RATE 10
LABEL 377 MAX_LABEL ENCODING BNR SDI 0 RANGE 100 RESOLUTION 1 UNITS m RATE 10
`;
    const res = verifyArinc429Formal(src);
    assert.equal(res.verified, false);
    const invalidLabels = res.diagnostics.filter((d) => d.code === "ARINC429_LABEL_INVALID");
    assert.deepEqual(
      invalidLabels.map((d) => ({ labelOctal: d.labelOctal, line: d.line })),
      [
        { labelOctal: "888", line: 4 },
        { labelOctal: "400", line: 5 },
      ],
    );
  });

  it("detects ARINC429_FIELD_OVERLAP and ARINC429_FRAME_OVERFLOW while allowing distinct SDIs and disjoint bit slices", () => {
    const src = `
BUS FIELD_CHECK
RATE LOW
LABEL 203 ALT_A ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 10
LABEL 203 ALT_B ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 10
LABEL 203 ALT_CH2 ENCODING BNR SDI 1 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 10
LABEL 270 DISC_A ENCODING DISCRETE SDI 0 BITS 11..18 UNITS bits RATE 10
LABEL 270 DISC_B ENCODING DISCRETE SDI 0 BITS 19..29 UNITS bits RATE 10
LABEL 271 SSM_ENCROACH ENCODING BNR SDI 0 BITS 15..30 RANGE 100 RESOLUTION 1 UNITS m RATE 10
LABEL 206 BAD_SDI ENCODING BNR SDI 4 RANGE 1024 RESOLUTION 0.5 UNITS kt RATE 10
LABEL 207 OVER_32BITS ENCODING DISCRETE SDI 0 BITS 11..34 UNITS bits RATE 10
WORD 0x1FFFFFFFF
`;
    const res = verifyArinc429Formal(src);
    assert.equal(res.verified, false);

    const overlaps = res.diagnostics.filter((d) => d.code === "ARINC429_FIELD_OVERLAP");
    assert.deepEqual(
      overlaps.map((d) => ({ signalName: d.signalName, line: d.line })),
      [
        { signalName: "ALT_B", line: 5 },
        { signalName: "SSM_ENCROACH", line: 9 },
      ],
    );
    // Distinct SDI (ALT_CH2) and disjoint slices (DISC_A / DISC_B) must not report overlaps
    assert.ok(!overlaps.some((d) => d.signalName === "ALT_CH2" || d.signalName === "DISC_B"));

    const overflows = res.diagnostics.filter((d) => d.code === "ARINC429_FRAME_OVERFLOW");
    assert.deepEqual(
      overflows.map((d) => d.line),
      [10, 11, 12],
    );
  });

  it("detects ARINC429_FRAME_OVERFLOW when bus schedule exceeds 100% bandwidth capacity", () => {
    const overloaded = `
BUS LOW_OVERLOAD
RATE LOW
LABEL 203 ALTITUDE ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 200
LABEL 206 AIRSPEED ENCODING BNR SDI 0 RANGE 1024 RESOLUTION 0.00390625 UNITS kt RATE 200
`;
    const res = verifyArinc429Formal(overloaded);
    assert.equal(res.verified, false);
    assert.ok(res.diagnostics.some((d) => d.code === "ARINC429_FRAME_OVERFLOW"));
  });

  it("detects ARINC429_BITWIDTH_OVERFLOW via KnownBitsValue for BNR signed, explicit min/max, and BCD limits", () => {
    const src = `
BUS BITWIDTH_CHECK
RATE HIGH
LABEL 203 ALT_OVER ENCODING BNR SDI 0 RANGE 200000 RESOLUTION 0.5 UNITS m RATE 10
LABEL 206 SPD_SLICE_OVER ENCODING BNR SDI 0 BITS 11..20 MIN -600 MAX 600 RESOLUTION 1.0 UNITS m/s RATE 10
LABEL 034 BCD_OVER ENCODING BCD SDI 0 RANGE 90000 RESOLUTION 1.0 UNITS Hz RATE 5
LABEL 324 PITCH_OK ENCODING BNR SDI 0 RANGE 180 RESOLUTION 0.0054931640625 UNITS deg RATE 50
`;
    const res = verifyArinc429Formal(src);
    assert.equal(res.verified, false);
    const bitOverflows = res.diagnostics.filter((d) => d.code === "ARINC429_BITWIDTH_OVERFLOW");
    assert.deepEqual(
      bitOverflows.map((d) => ({ signalName: d.signalName, line: d.line })),
      [
        { signalName: "ALT_OVER", line: 4 },
        { signalName: "SPD_SLICE_OVER", line: 5 },
        { signalName: "BCD_OVER", line: 6 },
      ],
    );
  });

  it("certifies clean ARINC 429 frames and normalizes/preserves SI units cleanly", () => {
    const w203 = formatArinc429Hex(encodeArinc429Word({ label: "203", value: 10000, resolution: 0.5 }));
    const w324 = formatArinc429Hex(encodeArinc429Word({ label: "324", value: 2.5 }));
    const clean = `
BUS CLEAN_AVIONICS
RATE HIGH
LABEL 203 ALTITUDE_M ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS m RATE 20
LABEL 206 GROUND_SPEED ENCODING BNR SDI 0 RANGE 1024 RESOLUTION 0.00390625 UNITS kt RATE 20
LABEL 211 TAT ENCODING BNR SDI 0 RANGE 512 RESOLUTION 0.001953125 UNITS degC RATE 4
LABEL 212 TIMER ENCODING BNR SDI 0 RANGE 3600 RESOLUTION 0.0625 UNITS s RATE 10
LABEL 324 PITCH ENCODING BNR SDI 1 RANGE 180 RESOLUTION 0.0054931640625 UNITS deg RATE 50
LABEL 244 FUEL_MASS ENCODING BNR SDI 0 RANGE 32768 RESOLUTION 0.5 UNITS kg RATE 10
LABEL 245 STATIC_PRESS ENCODING BNR SDI 0 RANGE 120000 RESOLUTION 1.0 UNITS Pa RATE 10
LABEL 034 VOR_FREQ ENCODING BCD SDI 1 RESOLUTION 0.01 UNITS MHz RATE 5
FRAME 0.000 WORD ${w203}
FRAME 0.020 WORD ${w324}
`;

    const res = verifyArinc429Formal(clean);
    assert.equal(res.verified, true);
    assert.equal(res.labelsChecked, 8);
    assert.equal(res.framesChecked, 2);
    assert.equal(res.diagnostics.length, 0);

    const expectedUnits: Record<string, string> = {
      ALTITUDE_M: "m",
      GROUND_SPEED: "m/s",
      TAT: "K",
      TIMER: "s",
      PITCH: "rad",
      FUEL_MASS: "kg",
      STATIC_PRESS: "Pa",
      VOR_FREQ: "Hz",
    };
    assert.deepEqual(res.signalUnits, expectedUnits);
    assert.deepEqual(extractArinc429SignalUnits(clean), expectedUnits);
  });

  it("surfaces formal verifier diagnostics through LSP validateArinc429", () => {
    const faultyLsp = `
BUS FAULTY_LSP
RATE HIGH
LABEL 999 BAD_LBL ENCODING BNR
LABEL 203 ALT_OVER ENCODING BNR SDI 0 RANGE 300000 RESOLUTION 0.5 UNITS ft RATE 10
LABEL 203 ALT_DUP ENCODING BNR SDI 0 RANGE 131072 RESOLUTION 0.5 UNITS ft RATE 10
`;
    const diags = validateArinc429(faultyLsp, "faulty.a429");
    const formalDiags = diags.filter((d) => d.source === "modelscript-arinc429-formal");

    assert.ok(formalDiags.some((d) => d.code === "ARINC429_LABEL_INVALID" && d.range.start.line === 3));
    assert.ok(formalDiags.some((d) => d.code === "ARINC429_BITWIDTH_OVERFLOW" && d.range.start.line === 4));
    assert.ok(formalDiags.some((d) => d.code === "ARINC429_FIELD_OVERLAP" && d.range.start.line === 5));
  });
});

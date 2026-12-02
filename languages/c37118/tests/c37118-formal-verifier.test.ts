// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractC37118SignalUnits, getC37118Diagnostics, verifyC37118Formal } from "../src/index.js";

describe("IEEE C37.118 Formal Verifier (Rate + Frame Capacity + KnownBitsValue + SI Units)", () => {
  it("flags invalid reporting rates and nominal frequencies (C37118_RATE_INVALID)", () => {
    const zeroRate = `
pmu PMU_ZERO idcode=10 fnom=60 rate=0
phasor VA V format=polar scale=1.0
`;
    const r1 = verifyC37118Formal(zeroRate);
    assert.equal(r1.verified, false);
    assert.ok(r1.diagnostics.some((d) => d.code === "C37118_RATE_INVALID" && d.line === 2));

    const mismatch50on60 = `
pmu PMU_MISMATCH idcode=11 fnom=60 rate=50
phasor VA V format=polar scale=1.0
`;
    const r2 = verifyC37118Formal(mismatch50on60);
    assert.equal(r2.verified, false);
    assert.ok(r2.diagnostics.some((d) => d.code === "C37118_RATE_INVALID"));

    const badFnom = `
pmu PMU_FNOM idcode=12 fnom=45 rate=15
phasor VA V format=polar scale=1.0
`;
    const r3 = verifyC37118Formal(badFnom);
    assert.equal(r3.verified, false);
    assert.ok(r3.diagnostics.some((d) => d.code === "C37118_RATE_INVALID"));

    const excessiveRate = `
pmu PMU_FAST idcode=13 fnom=60 rate=600
phasor VA V format=polar scale=1.0
`;
    const r4 = verifyC37118Formal(excessiveRate);
    assert.equal(r4.verified, false);
    assert.ok(r4.diagnostics.some((d) => d.code === "C37118_RATE_INVALID"));
  });

  it("detects C37118_FRAME_OVERFLOW when frame byte-size exceeds 16-bit FRAMESIZE or MTU capacity", () => {
    const manyPhasors = Array.from({ length: 3300 }, (_, idx) => `phasor P_${idx} V format=polar scale=1.0`).join("\n");
    const bigCfg = `
pmu PMU_OVERSIZE idcode=20 fnom=60 rate=30
${manyPhasors}
`;
    const resBig = verifyC37118Formal(bigCfg);
    assert.equal(resBig.verified, false);
    assert.ok(resBig.cfg2FrameBytes > 65535);
    assert.ok(resBig.diagnostics.some((d) => d.code === "C37118_FRAME_OVERFLOW"));

    const mtuBounded = `
pmu PMU_MTU idcode=21 fnom=60 rate=30 mtu=128
phasor VA V format=polar scale=1.0
phasor VB V format=polar scale=1.0
phasor VC V format=polar scale=1.0
phasor IA I format=polar scale=1.0
`;
    const resMtu = verifyC37118Formal(mtuBounded);
    assert.equal(resMtu.verified, false);
    assert.ok(resMtu.diagnostics.some((d) => d.code === "C37118_FRAME_OVERFLOW"));
  });

  it("detects C37118_PHASOR_RANGE_OVERFLOW via KnownBitsValue 16-bit signed/unsigned intervals", () => {
    const src = `
pmu PMU_SCALE idcode=30 fnom=60 rate=60
phasor V_POLAR_OVER V format=polar scale=1.0 mag=80000 ang=0.0
phasor V_RECT_OVER V format=rectangular scale=1.0 mag=40000 ang=0.0
phasor V_SCALED_OK V format=polar scale=10.0 mag=138000 ang=0.0
analog P_OVER units=MW scale=1.0 init=40000
analog P_OK units=MW scale=1.0 init=98.2
`;
    const res = verifyC37118Formal(src);
    assert.equal(res.verified, false);
    const overflows = res.diagnostics.filter((d) => d.code === "C37118_PHASOR_RANGE_OVERFLOW");
    assert.deepEqual(
      overflows.map((d) => ({ channelName: d.channelName, line: d.line })),
      [
        { channelName: "V_POLAR_OVER", line: 3 },
        { channelName: "V_RECT_OVER", line: 4 },
        { channelName: "P_OVER", line: 6 },
      ],
    );
  });

  it("certifies clean 50/60 Hz PMU configurations (text and JSON) and extracts SI units", () => {
    const cleanText = `
pmu Sub_50Hz idcode=101 fnom=50 rate=25
phasor VA V format=polar scale=10.0 mag=230000 ang=0.0
phasor IA I format=polar scale=1.0 mag=420 ang=-12.5
analog P_MW units=MW scale=1.0 init=98.2
analog FREQ_HZ units=Hz scale=0.01 init=50.0
analog DELTA_ANG units=deg scale=0.1 init=15.0
digital BRK_52A
frame 2026-11-17T20:00:00.000Z 50.001 0.002
`;

    const res = verifyC37118Formal(cleanText);
    assert.equal(res.verified, true);
    assert.equal(res.fnom, 50);
    assert.equal(res.dataRate, 25);
    assert.equal(res.phasorsChecked, 2);
    assert.equal(res.analogsChecked, 3);
    assert.equal(res.diagnostics.length, 0);
    assert.ok(res.dataFrameBytes > 0 && res.dataFrameBytes <= 65535);

    const expectedUnits: Record<string, string> = {
      VA: "V",
      IA: "A",
      P_MW: "W",
      FREQ_HZ: "Hz",
      DELTA_ANG: "rad",
    };
    assert.deepEqual(res.signalUnits, expectedUnits);
    assert.deepEqual(extractC37118SignalUnits(cleanText), expectedUnits);

    const cleanJson = JSON.stringify({
      stn: "PDC_JSON",
      idcode: 500,
      fnom: 60,
      dataRate: 30,
      phasors: [
        { name: "V1_BUS", type: "V", format: "polar", scale: 10.0, mag: 500000, ang: 0.0 },
        { name: "I1_LINE", type: "I", format: "polar", scale: 1.0, mag: 1200, ang: -15.0 },
      ],
      analogs: [
        { name: "FLOW_W", units: "W", scale: 1.0, init: 1000 },
        { name: "PHASE_RAD", units: "rad", scale: 0.001, init: 0.25 },
      ],
      digitals: ["SYNC_OK"],
    });
    const jsonRes = verifyC37118Formal(cleanJson);
    assert.equal(jsonRes.verified, true);
    assert.equal(jsonRes.diagnostics.length, 0);
    assert.deepEqual(jsonRes.signalUnits, {
      V1_BUS: "V",
      I1_LINE: "A",
      FLOW_W: "W",
      PHASE_RAD: "rad",
    });
  });

  it("surfaces formal verifier diagnostics through LSP getC37118Diagnostics", () => {
    const faultyLsp = `
pmu Faulty_PMU idcode=42 fnom=60 rate=50
phasor VA V format=polar scale=1.0 mag=90000
analog P_MW units=MW scale=1.0 init=50000
`;
    const diags = getC37118Diagnostics(faultyLsp);
    const formalDiags = diags.filter((d) => d.source === "c37118-formal");

    assert.ok(formalDiags.some((d) => d.code === "C37118_RATE_INVALID" && d.line === 2));
    assert.ok(
      formalDiags.some((d) => d.code === "C37118_PHASOR_RANGE_OVERFLOW" && d.channelName === "VA" && d.line === 3),
    );
    assert.ok(
      formalDiags.some((d) => d.code === "C37118_PHASOR_RANGE_OVERFLOW" && d.channelName === "P_MW" && d.line === 4),
    );
  });
});

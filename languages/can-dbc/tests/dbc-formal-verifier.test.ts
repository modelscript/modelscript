// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractDbcSignalUnits, getCanDbcDiagnostics, verifyDbcFormal } from "../src/index.js";

describe("CAN-DBC Formal Verifier (KnownBitsValue + Bit Packing + SI Units)", () => {
  it("should detect DBC_SIGNAL_OVERLAP for Intel and Motorola layouts while allowing disjoint mux branches", () => {
    const overlapDbc = `VERSION "1.0"
BU_: VCU BMS
BO_ 256 IntelOverlap: 8 VCU
 SG_ SigA : 0|12@1+ (1,0) [0|4095] "" BMS
 SG_ SigB : 8|8@1+ (1,0) [0|255] "" BMS
BO_ 257 MotoOverlap: 8 VCU
 SG_ MotoA : 7|16@0+ (1,0) [0|65535] "" BMS
 SG_ MotoB : 12|8@0+ (1,0) [0|255] "" BMS
BO_ 258 MuxValid: 8 VCU
 SG_ MuxSwitch M : 0|8@1+ (1,0) [0|255] "" BMS
 SG_ Branch0Sig m0 : 8|16@1+ (0.1,0) [0|500] "V" BMS
 SG_ Branch1Sig m1 : 8|16@1- (0.1,0) [-500|500] "A" BMS
BO_ 259 MuxSameBranchOverlap: 8 VCU
 SG_ MuxSel M : 0|8@1+ (1,0) [0|255] "" BMS
 SG_ M0A m0 : 8|16@1+ (1,0) [0|65535] "" BMS
 SG_ M0B m0 : 16|8@1+ (1,0) [0|255] "" BMS
`;

    const res = verifyDbcFormal(overlapDbc);
    assert.equal(res.verified, false);
    assert.equal(res.messagesChecked, 4);
    assert.equal(res.signalsChecked, 10);

    const overlaps = res.diagnostics.filter((d) => d.code === "DBC_SIGNAL_OVERLAP");
    assert.equal(overlaps.length, 3);
    assert.deepEqual(
      overlaps.map((d) => ({ signalName: d.signalName, line: d.line, messageId: d.messageId })),
      [
        { signalName: "SigB", line: 5, messageId: 256 },
        { signalName: "MotoB", line: 8, messageId: 257 },
        { signalName: "M0B", line: 16, messageId: 259 },
      ],
    );
    assert.ok(!res.diagnostics.some((d) => d.messageId === 258));
  });

  it("should detect DBC_FRAME_OVERFLOW when signals exceed DLC * 8 bit capacity", () => {
    const overflowDbc = `BU_: ECU1
BO_ 300 ShortFrame: 4 ECU1
 SG_ OkSig : 0|16@1+ (1,0) [0|65535] "rpm" ECU1
 SG_ OverIntel : 24|16@1+ (1,0) [0|65535] "m/s" ECU1
BO_ 301 MotoOverflow: 2 ECU1
 SG_ OverMoto : 7|24@0+ (1,0) [0|16777215] "" ECU1
`;

    const res = verifyDbcFormal(overflowDbc);
    assert.equal(res.verified, false);
    const frameOverflows = res.diagnostics.filter((d) => d.code === "DBC_FRAME_OVERFLOW");
    assert.equal(frameOverflows.length, 2);
    assert.equal(frameOverflows[0]?.signalName, "OverIntel");
    assert.equal(frameOverflows[0]?.line, 4);
    assert.equal(frameOverflows[1]?.signalName, "OverMoto");
    assert.equal(frameOverflows[1]?.line, 6);
  });

  it("should detect DBC_BITWIDTH_OVERFLOW via KnownBitsValue for signed, unsigned, and scaled bounds", () => {
    const bitwidthDbc = `BU_: ECU1
BO_ 400 BitwidthChecks: 8 ECU1
 SG_ UnsignedOverflow : 0|8@1+ (1,0) [0|300] "m/s" ECU1
 SG_ SignedOverflow : 8|8@1- (1,-40) [-40|125] "degC" ECU1
 SG_ ScaledOverflow : 16|8@1+ (0.1,0) [0|26.0] "V" ECU1
 SG_ TrivialWildcard : 24|8@1+ (1,10) [0|0] "" ECU1
 SG_ NonZeroEqualOverflow : 32|4@1+ (1,0) [20|20] "Hz" ECU1
 SG_ ValidNegScale : 40|8@1+ (-0.5,100) [-27.5|100] "kPa" ECU1
`;

    const res = verifyDbcFormal(bitwidthDbc);
    assert.equal(res.verified, false);
    const bitOverflows = res.diagnostics.filter((d) => d.code === "DBC_BITWIDTH_OVERFLOW");
    assert.deepEqual(
      bitOverflows.map((d) => ({ signalName: d.signalName, line: d.line })),
      [
        { signalName: "UnsignedOverflow", line: 3 },
        { signalName: "SignedOverflow", line: 4 },
        { signalName: "ScaledOverflow", line: 5 },
        { signalName: "NonZeroEqualOverflow", line: 7 },
      ],
    );
  });

  it("should certify valid CAN frames with 0 diagnostics and extract SI units cleanly", () => {
    const validDbc = `VERSION "1.0"
BU_: VCU BMS Inverter
BO_ 256 MotionState: 8 VCU
 SG_ Speed : 0|16@1+ (0.01,0) [0|300] "m/s" Inverter,BMS
 SG_ Accel : 16|16@1- (0.01,0) [-50|50] "m/s^2" Inverter
 SG_ YawRate : 39|16@0- (0.1,-100) [-100|100] "rad/s" Inverter
 SG_ AliveCounter : 48|8@1+ (1,0) [0|15] "" Inverter
`;

    const res = verifyDbcFormal(validDbc);
    assert.equal(res.verified, true);
    assert.equal(res.messagesChecked, 1);
    assert.equal(res.signalsChecked, 4);
    assert.equal(res.diagnostics.length, 0);
    assert.deepEqual(res.signalUnits, {
      Speed: "m/s",
      Accel: "m/s^2",
      YawRate: "rad/s",
    });

    const units = extractDbcSignalUnits(validDbc);
    assert.deepEqual(units, {
      Speed: "m/s",
      Accel: "m/s^2",
      YawRate: "rad/s",
    });
  });

  it("should surface formal verifier diagnostics through LSP getCanDbcDiagnostics", () => {
    const lspDbc = `VERSION "1.0"
BU_: VCU BMS
BO_ 512 FaultyFrame: 4 VCU
 SG_ Speed : 0|8@1+ (1,0) [0|500] "m/s" BMS
 SG_ OverlapSig : 4|8@1+ (1,0) [0|255] "A" BMS
 SG_ TooFar : 28|8@1+ (1,0) [0|255] "V" BMS
`;

    const diags = getCanDbcDiagnostics(lspDbc, "faulty.dbc");
    const formalDiags = diags.filter((d) => d.source === "can-dbc-formal");

    assert.ok(formalDiags.some((d) => d.code === "DBC_BITWIDTH_OVERFLOW" && d.range.start.line === 3));
    assert.ok(formalDiags.some((d) => d.code === "DBC_SIGNAL_OVERLAP" && d.range.start.line === 4));
    assert.ok(formalDiags.some((d) => d.code === "DBC_FRAME_OVERFLOW" && d.range.start.line === 5));
  });
});

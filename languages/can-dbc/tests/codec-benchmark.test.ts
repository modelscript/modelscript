// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeCanFrame, encodeCanFrame, parseDbc } from "../src/parser/dbc-parser.js";

const CODEC_DBC = `VERSION ""
BU_: ECU1 ECU2

BO_ 300 IntelFrame: 8 ECU1
 SG_ Speed : 0|16@1+ (0.1,0) [0|6553.5] "km/h" ECU2
 SG_ SignedDelta : 16|12@1- (0.5,-100) [-1124|923.5] "deg" ECU2
 SG_ Wide40Bit : 28|36@1+ (1,0) [0|68719476735] "" ECU2

BO_ 301 MotorolaFrame: 8 ECU1
 SG_ Moto16Aligned : 7|16@0+ (0.01,0) [0|655.35] "A" ECU2
 SG_ Moto12Unaligned : 19|12@0- (0.25,10) [-502|521.75] "V" ECU2

BO_ 2147484160 MuxFrame: 8 ECU1
 SG_ MuxSwitch M : 0|8@1+ (1,0) [0|255] "" ECU2
 SG_ Branch0Sig m0 : 8|16@1+ (0.1,0) [0|6553.5] "kW" ECU2
 SG_ Branch1Sig m1 : 8|16@1- (0.5,-20) [-16404|16363.5] "degC" ECU2
`;

describe("CAN-DBC Binary Frame Codec & Benchmark Accuracy", () => {
  const doc = parseDbc(CODEC_DBC);

  it("should encode and decode Intel little-endian unsigned, signed, and >32-bit signals within tolerance", () => {
    const input = {
      Speed: 123.4,
      SignedDelta: -145.5,
      Wide40Bit: 34_359_738_367,
    };
    const payload = encodeCanFrame(doc, 300, input);
    assert.equal(payload.length, 8);
    // Speed raw = 1234 = 0x04D2 -> byte0=0xD2, byte1=0x04
    assert.equal(payload[0], 0xd2);
    assert.equal(payload[1], 0x04);

    const decoded = decodeCanFrame(doc, 300, payload);
    assert.ok(Math.abs((decoded["Speed"] ?? 0) - input.Speed) <= 1e-6);
    assert.ok(Math.abs((decoded["SignedDelta"] ?? 0) - input.SignedDelta) <= 1e-6);
    assert.ok(Math.abs((decoded["Wide40Bit"] ?? 0) - input.Wide40Bit) <= 1e-6);
  });

  it("should encode and decode Motorola big-endian aligned and unaligned signed signals accurately", () => {
    const input = {
      Moto16Aligned: 46.6, // raw = 4660 = 0x1234 -> byte0=0x12, byte1=0x34
      Moto12Unaligned: -42.5,
    };
    const payload = encodeCanFrame(doc, 301, input);
    assert.equal(payload[0], 0x12);
    assert.equal(payload[1], 0x34);

    const decoded = decodeCanFrame(doc, 301, payload);
    assert.ok(Math.abs((decoded["Moto16Aligned"] ?? 0) - input.Moto16Aligned) <= 1e-6);
    assert.ok(Math.abs((decoded["Moto12Unaligned"] ?? 0) - input.Moto12Unaligned) <= 1e-6);
  });

  it("should encode and decode multiplexed CAN frames per mux selector branch", () => {
    const frame0 = encodeCanFrame(doc, 0x200, { MuxSwitch: 0, Branch0Sig: 45.2 }, true);
    const dec0 = decodeCanFrame(doc, 0x200, frame0, true);
    assert.equal(dec0["MuxSwitch"], 0);
    assert.ok(Math.abs((dec0["Branch0Sig"] ?? 0) - 45.2) <= 1e-6);
    assert.equal(dec0["Branch1Sig"], undefined);

    const frame1 = encodeCanFrame(doc, 0x200, { MuxSwitch: 1, Branch1Sig: -35.5 }, true);
    const dec1 = decodeCanFrame(doc, 0x200, frame1, true);
    assert.equal(dec1["MuxSwitch"], 1);
    assert.ok(Math.abs((dec1["Branch1Sig"] ?? 0) - -35.5) <= 1e-6);
    assert.equal(dec1["Branch0Sig"], undefined);
  });
});

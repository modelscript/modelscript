// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";

describe("MDF4 Writer Deterministic Round-Trip", () => {
  it("should round-trip uncompressed ##DT multi-group, multi-type channels", () => {
    const buf1 = writeMdf4([
      {
        name: "Chassis",
        times: [0.0, 0.05, 0.1],
        channels: [
          { name: "Speed", unit: "m/s", dataType: "float_be", bitCount: 32, values: [10.5, 11.25, 12.0] },
          { name: "Gear", unit: "", dataType: "int_be", bitCount: 16, values: [-1, 0, 3] },
          {
            name: "Payload",
            dataType: "byte_array",
            bitCount: 32,
            rawBytes: [
              new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
              new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
              new Uint8Array([0x01, 0x02, 0x03, 0x04]),
            ],
          },
        ],
      },
      {
        name: "Thermal",
        times: [0.0, 1.0],
        channels: [
          {
            name: "CoolantTemp",
            unit: "degC",
            dataType: "uint_le",
            bitCount: 8,
            conversion: { kind: "linear", coefficients: [-40, 0.5] },
            values: [25.0, 80.5],
          },
        ],
      },
    ]);

    const buf2 = writeMdf4([
      {
        name: "Chassis",
        times: [0.0, 0.05, 0.1],
        channels: [
          { name: "Speed", unit: "m/s", dataType: "float_be", bitCount: 32, values: [10.5, 11.25, 12.0] },
          { name: "Gear", unit: "", dataType: "int_be", bitCount: 16, values: [-1, 0, 3] },
          {
            name: "Payload",
            dataType: "byte_array",
            bitCount: 32,
            rawBytes: [
              new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
              new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
              new Uint8Array([0x01, 0x02, 0x03, 0x04]),
            ],
          },
        ],
      },
      {
        name: "Thermal",
        times: [0.0, 1.0],
        channels: [
          {
            name: "CoolantTemp",
            unit: "degC",
            dataType: "uint_le",
            bitCount: 8,
            conversion: { kind: "linear", coefficients: [-40, 0.5] },
            values: [25.0, 80.5],
          },
        ],
      },
    ]);

    assert.deepEqual(buf1, buf2, "Writer output must be byte-for-byte deterministic");

    const doc = parseMdf4(buf1);
    assert.equal(doc.parseErrors.length, 0);
    assert.equal(doc.dataGroups.length, 2);

    const chassis = doc.dataGroups[0]!.channelGroups[0]!;
    assert.ok(Math.abs(chassis.channels[1]!.data!.values[1]! - 11.25) <= 1e-6);
    assert.deepEqual(Array.from(chassis.channels[2]!.data!.values), [-1, 0, 3]);
    assert.deepEqual(Array.from(chassis.channels[3]!.data!.rawBytes![0]!), [0xde, 0xad, 0xbe, 0xef]);

    const thermal = doc.dataGroups[1]!.channelGroups[0]!;
    assert.deepEqual(Array.from(thermal.channels[1]!.data!.values), [25.0, 80.5]);
  });

  it("should round-trip zlib-compressed ##DZ blocks accurately", () => {
    const times = Float64Array.from({ length: 100 }, (_, i) => i * 0.01);
    const sig = Float64Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.1) * 50.0);

    const compressedBuf = writeMdf4(
      [{ name: "SineWave", times, channels: [{ name: "Current", unit: "A", values: sig }] }],
      { compress: true },
    );
    const rawBuf = writeMdf4([{ name: "SineWave", times, channels: [{ name: "Current", unit: "A", values: sig }] }], {
      compress: false,
    });

    assert.ok(compressedBuf.length < rawBuf.length, "Compressed ##DZ should be smaller than uncompressed ##DT");
    const doc = parseMdf4(compressedBuf);
    assert.equal(doc.parseErrors.length, 0);
    const parsedSig = doc.dataGroups[0]!.channelGroups[0]!.channels[1]!.data!.values;
    assert.equal(parsedSig.length, 100);
    for (let i = 0; i < 100; i++) {
      assert.ok(Math.abs(parsedSig[i]! - sig[i]!) <= 1e-12);
    }
  });
});

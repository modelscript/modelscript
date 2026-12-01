// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BitReader,
  BitWriter,
  decodeBufrBinary,
  encodeBufrBinary,
  expandBufrDescriptors,
  lintBufr,
  parseBufrDescriptor,
  parseBufrText,
} from "../src/index.js";

describe("@modelscript/bufr Binary Bit-Stream Codec (Ed. 3 & Ed. 4)", () => {
  it("packs and unpacks arbitrary bit-widths and missing values via BitWriter/BitReader", () => {
    const writer = new BitWriter();
    writer.writeBits(72, 7);
    writer.writeBits(493, 10);
    writer.writeAllOnes(12); // missing
    writer.writeString("KOAK", 32);
    const bytes = writer.finish();

    const reader = new BitReader(bytes);
    const r1 = reader.readBits(7);
    const r2 = reader.readBits(10);
    const r3 = reader.readBits(12);
    const r4 = reader.readString(32);

    assert.equal(r1.value, 72);
    assert.equal(r1.isMissing, false);
    assert.equal(r2.value, 493);
    assert.equal(r3.isMissing, true);
    assert.equal(r4, "KOAK");
  });

  it("round-trips BUFR Edition 4 SYNOP message with Table D sub-sequences", () => {
    const src = `
BUFR EDITION 4
SECTION 1
  CENTRE = 7
  SUBCENTRE = 1
  CATEGORY = 0
  VERSION = 38
  YEAR = 2026
  MONTH = 6
  DAY = 15
  HOUR = 12
  MINUTE = 30
  SECOND = 0
SECTION 3
  SUBSETS = 1
  3-01-001
  3-01-011
  3-01-012
  3-01-022
  0-10-004
  0-10-051
  0-12-101
  0-12-103
  0-13-003
  0-11-001
  0-11-002
  0-13-011
SECTION 4
  SUBSET 1:
    0-01-001 = 72
    0-01-002 = 493
    0-04-001 = 2026
    0-04-002 = 6
    0-04-003 = 15
    0-04-004 = 12
    0-04-005 = 30
    0-05-001 = 37.75000
    0-06-001 = -122.22000
    0-07-001 = 3
    0-10-004 = 101320
    0-10-051 = 101350
    0-12-101 = 291.15
    0-12-103 = 285.15
    0-13-003 = 68
    0-11-001 = 270
    0-11-002 = 6.5
    0-13-011 = 1.2
7777
`;
    const orig = parseBufrText(src);
    const encoded = encodeBufrBinary(orig);

    // Check BUFR magic and 7777 trailer
    assert.equal(String.fromCharCode(...encoded.slice(0, 4)), "BUFR");
    assert.equal(encoded[7], 4);
    assert.equal(String.fromCharCode(...encoded.slice(encoded.length - 4)), "7777");

    const decoded = decodeBufrBinary(encoded);
    assert.equal(decoded.section0.edition, 4);
    assert.equal(decoded.hasEndMarker, true);
    assert.equal(decoded.section1.year, 2026);
    assert.equal(decoded.subsets.length, 1);
    assert.equal(decoded.subsets[0]?.values.length, 18);

    const lat = decoded.subsets[0]?.values.find((v) => v.descriptor === "0-05-001")?.value as number;
    const lon = decoded.subsets[0]?.values.find((v) => v.descriptor === "0-06-001")?.value as number;
    const temp = decoded.subsets[0]?.values.find((v) => v.descriptor === "0-12-101")?.value as number;
    assert.ok(Math.abs(lat - 37.75) < 1e-5);
    assert.ok(Math.abs(lon - -122.22) < 1e-5);
    assert.ok(Math.abs(temp - 291.15) < 1e-2);
  });

  it("round-trips BUFR Edition 3 radiosonde message with delayed replication (3-09-052)", () => {
    const src = `
BUFR EDITION 3
SECTION 1
  CENTRE = 98
  CATEGORY = 2
  VERSION = 14
  YEAR = 2025
  MONTH = 11
  DAY = 20
  HOUR = 0
  MINUTE = 0
SECTION 3
  SUBSETS = 1
  3-09-052
SECTION 4
  SUBSET 1:
    0-01-001 = 72
    0-01-002 = 493
    0-04-001 = 2025
    0-04-002 = 11
    0-04-003 = 20
    0-04-004 = 0
    0-04-005 = 0
    0-05-001 = 37.75000
    0-06-001 = -122.22000
    0-07-001 = 3
    0-31-002 = 2
    0-07-004 = 100000
    0-10-009 = 110
    0-12-101 = 288.15
    0-12-103 = 282.15
    0-11-001 = 260
    0-11-002 = 5.0
    0-07-004 = 50000
    0-10-009 = 5570
    0-12-101 = 252.15
    0-12-103 = 240.15
    0-11-001 = 285
    0-11-002 = 24.5
7777
`;
    const orig = parseBufrText(src);
    const encoded = encodeBufrBinary(orig);
    assert.equal(encoded[7], 3);

    const decoded = decodeBufrBinary(encoded);
    assert.equal(decoded.section0.edition, 3);
    assert.equal(decoded.hasEndMarker, true);
    const repCount = decoded.subsets[0]?.values.find((v) => v.descriptor === "0-31-002")?.value;
    assert.equal(repCount, 2);
    const pressures = decoded.subsets[0]?.values.filter((v) => v.descriptor === "0-07-004").map((v) => v.value);
    assert.deepEqual(pressures, [100000, 50000]);
  });

  it("expands and round-trips full WMO-No. 306 Edition 4 SYNOP sequence 3-07-080", () => {
    const seqDesc = parseBufrDescriptor("3-07-080");
    assert.ok(seqDesc);

    const expanded = expandBufrDescriptors([seqDesc], { delayedCounts: [1, 0] });
    assert.equal(expanded.unknownDescriptors.length, 0);
    assert.equal(expanded.replicationErrors.length, 0);

    const overrides: Record<string, number | string | null> = {
      "0-01-001": 3,
      "0-01-002": 301,
      "0-01-015": "MONA",
      "0-02-001": 0,
      "0-04-001": 2014,
      "0-04-002": 10,
      "0-04-003": 18,
      "0-04-004": 21,
      "0-04-005": 0,
      "0-05-001": 53.25979,
      "0-06-001": -4.37492,
      "0-07-030": 62.0,
      "0-07-031": 62.5,
      "0-10-004": 99840,
      "0-10-051": 100550,
      "0-10-061": -120,
      "0-10-063": 7,
      "0-12-101": 288.45,
      "0-12-103": 285.15,
      "0-13-003": 81,
      "0-20-001": 25000,
      "0-20-010": 75,
      "0-11-001": 210,
      "0-11-002": 8.2,
    };

    let delaySeen = 0;
    const values = expanded.elements.map((el) => {
      const code = el.descriptor.code;
      if (code === "0-31-001") {
        const count = delaySeen === 0 ? 1 : 0;
        delaySeen++;
        return { descriptor: code, name: el.tableB?.name, value: count, unit: el.tableB?.unit };
      }
      return {
        descriptor: code,
        name: el.tableB?.name,
        value: code in overrides ? overrides[code]! : null,
        unit: el.tableB?.unit,
      };
    });

    const msg = parseBufrText(`
BUFR EDITION 4
SECTION 1
  CENTRE = 74
  SUBCENTRE = 0
  CATEGORY = 0
  VERSION = 17
  YEAR = 2014
  MONTH = 10
  DAY = 18
  HOUR = 21
  MINUTE = 0
  SECOND = 0
SECTION 3
  SUBSETS = 1
  3-07-080
SECTION 4
7777
`);
    msg.subsets = [{ index: 1, label: "SUBSET_1", values }];

    const encoded = encodeBufrBinary(msg);
    const decoded = decodeBufrBinary(encoded);

    assert.equal(decoded.section0.edition, 4);
    assert.equal(decoded.hasEndMarker, true);
    assert.equal(decoded.subsets.length, 1);
    assert.equal(decoded.subsets[0]?.values.length, expanded.elements.length);
    assert.equal(lintBufr(decoded).length, 0);

    const getVal = (code: string) => decoded.subsets[0]?.values.find((v) => v.descriptor === code)?.value;
    assert.equal(getVal("0-01-001"), 3);
    assert.equal(getVal("0-01-002"), 301);
    assert.equal(getVal("0-01-015"), "MONA");
    assert.equal(getVal("0-04-001"), 2014);
    assert.equal(getVal("0-04-002"), 10);
    assert.equal(getVal("0-04-003"), 18);
    assert.equal(getVal("0-04-004"), 21);
    assert.ok(Math.abs((getVal("0-05-001") as number) - 53.25979) < 1e-5);
    assert.ok(Math.abs((getVal("0-06-001") as number) - -4.37492) < 1e-5);
    assert.equal(getVal("0-10-004"), 99840);
    assert.equal(getVal("0-10-051"), 100550);
    assert.ok(Math.abs((getVal("0-12-101") as number) - 288.45) < 1e-2);
    assert.ok(Math.abs((getVal("0-12-103") as number) - 285.15) < 1e-2);
  });
});

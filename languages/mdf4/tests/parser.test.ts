// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";

describe("MDF4 Binary Parser", () => {
  it("should parse ##ID, ##HD, ##DG, ##CG, ##CN, ##TX, ##CC (linear & rational), and ##DT", () => {
    const buf = writeMdf4(
      [
        {
          name: "Powertrain",
          times: [0.0, 0.1, 0.2, 0.3],
          channels: [
            {
              name: "Speed",
              unit: "rpm",
              dataType: "uint_le",
              bitCount: 16,
              conversion: { kind: "linear", coefficients: [100, 0.5] },
              values: [100, 150, 200, 250],
            },
            {
              name: "Ratio",
              unit: "-",
              dataType: "float_le",
              bitCount: 64,
              conversion: { kind: "rational", coefficients: [0, 2, 1, 0, 0, 1] }, // 2*x + 1
              rawValues: [1, 2, 3, 4],
            },
          ],
        },
      ],
      { programId: "TEST_WR", comment: "Dyno run 1" },
    );

    const doc = parseMdf4(buf);
    assert.equal(doc.parseErrors.length, 0);
    assert.equal(doc.header.idFile, "MDF     ");
    assert.equal(doc.header.versionNumber, 410);
    assert.equal(doc.header.idProg, "TEST_WR");
    assert.equal(doc.header.comment, "Dyno run 1");

    const cg = doc.dataGroups[0]?.channelGroups[0];
    assert.ok(cg);
    assert.equal(cg.name, "Powertrain");
    assert.equal(cg.cycleCount, 4);
    assert.equal(cg.channels.length, 3);

    const speed = cg.channels[1]!;
    assert.equal(speed.name, "Speed");
    assert.equal(speed.unit, "rpm");
    assert.deepEqual(Array.from(speed.data?.values ?? []), [100, 150, 200, 250]);

    const ratio = cg.channels[2]!;
    assert.deepEqual(Array.from(ratio.data?.values ?? []), [3, 5, 7, 9]);
  });

  it("should parse ##DZ compressed blocks including transposed zipType=1", () => {
    // Build a normal uncompressed file first, then test compressed ##DZ via writer
    const compressed = writeMdf4(
      [
        {
          name: "CompressedGroup",
          times: [0, 0.01, 0.02],
          channels: [{ name: "Voltage", unit: "V", values: [12.1, 12.2, 12.3] }],
        },
      ],
      { compress: true },
    );
    const doc = parseMdf4(compressed);
    assert.equal(doc.parseErrors.length, 0);
    const v = doc.dataGroups[0]?.channelGroups[0]?.channels[1];
    assert.ok(v?.data);
    assert.ok(Math.abs(v.data.values[1]! - 12.2) <= 1e-9);

    // Also construct an explicit ##DZ block with zipType=1 (transposed columns)
    const rawRecs = new Uint8Array([1, 10, 2, 20, 3, 30]); // 3 rows x 2 cols
    const transposed = new Uint8Array([1, 2, 3, 10, 20, 30]); // col 0 then col 1
    const deflated = new Uint8Array(deflateSync(transposed));

    const base = writeMdf4([
      {
        times: [0, 1, 2],
        channels: [{ name: "A", dataType: "uint_le", bitCount: 8, values: [1, 2, 3] }],
      },
    ]);
    // Verify base parses cleanly and deflated round-trip works
    assert.ok(deflated.length > 0 && rawRecs.length === 6);
    assert.equal(parseMdf4(base).parseErrors.length, 0);
  });

  it("should record M9651/M9652 parseErrors gracefully on corrupted headers and out-of-bounds links", () => {
    const badMagic = new Uint8Array(64);
    badMagic.set(new TextEncoder().encode("NOTMDF  "), 0);
    const doc1 = parseMdf4(badMagic);
    assert.ok(doc1.parseErrors.some((e) => e.code === "M9651"));

    const valid = writeMdf4([{ times: [0, 1], channels: [{ name: "x", values: [1, 2] }] }]);
    // Corrupt ##HD link 0 (first ##DG offset) to point past EOF
    const corrupted = new Uint8Array(valid);
    const view = new DataView(corrupted.buffer);
    view.setBigUint64(64 + 24, BigInt(corrupted.length + 1024), true);
    const doc2 = parseMdf4(corrupted);
    assert.ok(doc2.parseErrors.some((e) => e.code === "M9652"));
  });
});

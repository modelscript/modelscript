// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintMdf4 } from "../src/lints/mdf4-linter.js";
import { parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";
import type { Mdf4Document } from "../src/types.js";

describe("MDF4 Linter (M9651-M9660)", () => {
  it("should pass cleanly with zero diagnostics on a valid MDF4 file", () => {
    const buf = writeMdf4([
      {
        name: "Clean",
        times: [0.0, 0.01, 0.02, 0.03],
        channels: [{ name: "Voltage", unit: "V", values: [400, 401, 402, 403] }],
      },
    ]);
    const diags = lintMdf4(parseMdf4(buf));
    assert.equal(diags.length, 0);
  });

  it("should report M9651 invalid magic/version and M9652 truncated link", () => {
    const bad = new Uint8Array(64);
    const doc1 = parseMdf4(bad);
    assert.ok(lintMdf4(doc1).some((d) => d.code === "M9651"));

    const valid = writeMdf4([{ times: [0, 1], channels: [{ name: "v", values: [1, 2] }] }]);
    const trunc = valid.slice(0, valid.length - 8);
    // Point ##DG link past truncated end
    const corrupted = new Uint8Array(valid);
    new DataView(corrupted.buffer).setBigUint64(64 + 24, BigInt(valid.length + 100), true);
    assert.ok(lintMdf4(parseMdf4(corrupted)).some((d) => d.code === "M9652"));
    void trunc;
  });

  it("should report M9653 missing master, M9654 non-monotonic time, M9655 duplicate name, M9656 invalid bit layout", () => {
    const doc: Mdf4Document = {
      header: {
        idFile: "MDF     ",
        idVers: "4.10    ",
        idProg: "TEST",
        versionNumber: 410,
        startTimeNs: 0n,
        tzOffsetMin: 0,
        dstOffsetMin: 0,
        timeFlags: 0,
        timeClass: 0,
      },
      parseErrors: [],
      dataGroups: [
        {
          recordIdSize: 0,
          channelGroups: [
            {
              name: "NoMaster",
              cycleCount: 2,
              dataBytes: 8,
              channels: [
                {
                  name: "Dup",
                  unit: "V",
                  dataType: "float_le",
                  bitOffset: 0,
                  bitCount: 64,
                  byteOffset: 0,
                  channelType: "value",
                  conversion: { kind: "identity", coefficients: [] },
                  data: { times: new Float64Array([0, 1]), values: new Float64Array([1, 2]) },
                },
                {
                  name: "Dup",
                  unit: "V",
                  dataType: "float_le",
                  bitOffset: 0,
                  bitCount: 64,
                  byteOffset: 4, // overflows 8-byte record
                  channelType: "value",
                  conversion: { kind: "identity", coefficients: [] },
                  data: { times: new Float64Array([0, 1]), values: new Float64Array([3, 4]) },
                },
              ],
            },
            {
              name: "RetrogradeTime",
              cycleCount: 3,
              dataBytes: 16,
              channels: [
                {
                  name: "time",
                  unit: "s",
                  dataType: "float_le",
                  bitOffset: 0,
                  bitCount: 64,
                  byteOffset: 0,
                  channelType: "master",
                  conversion: { kind: "identity", coefficients: [] },
                  data: { times: new Float64Array([0, 0.5, 0.2]), values: new Float64Array([0, 0.5, 0.2]) },
                },
              ],
            },
          ],
        },
      ],
    };

    const diags = lintMdf4(doc);
    assert.ok(diags.some((d) => d.code === "M9653"));
    assert.ok(diags.some((d) => d.code === "M9654"));
    assert.ok(diags.some((d) => d.code === "M9655"));
    assert.ok(diags.some((d) => d.code === "M9656"));
  });

  it("should report M9657 invalid conversion, M9658 NaN/Inf, M9659 sampling jitter, M9660 empty group", () => {
    const doc: Mdf4Document = {
      header: {
        idFile: "MDF     ",
        idVers: "4.10    ",
        idProg: "TEST",
        versionNumber: 410,
        startTimeNs: 0n,
        tzOffsetMin: 0,
        dstOffsetMin: 0,
        timeFlags: 0,
        timeClass: 0,
      },
      parseErrors: [],
      dataGroups: [
        {
          recordIdSize: 0,
          channelGroups: [
            {
              name: "EmptyGroup",
              cycleCount: 0,
              dataBytes: 8,
              channels: [
                {
                  name: "time",
                  unit: "s",
                  dataType: "float_le",
                  bitOffset: 0,
                  bitCount: 64,
                  byteOffset: 0,
                  channelType: "master",
                  conversion: { kind: "identity", coefficients: [] },
                },
              ],
            },
            {
              name: "JitterAndNaN",
              cycleCount: 5,
              dataBytes: 16,
              channels: [
                {
                  name: "time",
                  unit: "s",
                  dataType: "float_le",
                  bitOffset: 0,
                  bitCount: 64,
                  byteOffset: 0,
                  channelType: "master",
                  conversion: { kind: "identity", coefficients: [] },
                  data: {
                    times: new Float64Array([0.0, 0.01, 0.02, 0.03, 0.2]),
                    values: new Float64Array([0.0, 0.01, 0.02, 0.03, 0.2]),
                  },
                },
                {
                  name: "BadSignal",
                  unit: "A",
                  dataType: "float_le",
                  bitOffset: 0,
                  bitCount: 64,
                  byteOffset: 8,
                  channelType: "value",
                  conversion: { kind: "linear", coefficients: [1] }, // missing P2 -> M9657
                  data: {
                    times: new Float64Array([0.0, 0.01, 0.02, 0.03, 0.2]),
                    values: new Float64Array([1, 2, Number.NaN, 4, 5]),
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    const diags = lintMdf4(doc);
    assert.ok(diags.some((d) => d.code === "M9657"));
    assert.ok(diags.some((d) => d.code === "M9658"));
    assert.ok(diags.some((d) => d.code === "M9659"));
    assert.ok(diags.some((d) => d.code === "M9660"));
  });
});

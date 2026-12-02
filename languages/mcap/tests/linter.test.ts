// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintMcap } from "../src/lints/mcap-linter.js";
import { encodeCdrFloat64 } from "../src/parser/cdr-codec.js";
import { MCAP_MAGIC, McapOpcode, parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";
import type { McapDocument } from "../src/types.js";

describe("MCAP Linter (M9701-M9710)", () => {
  it("should pass cleanly with zero diagnostics on a valid MCAP recording", () => {
    const buf = writeMcap({
      schemas: [{ id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg" }],
      channels: [{ id: 1, schemaId: 1, topic: "/speed", messageEncoding: "cdr" }],
      messages: [
        { channelId: 1, sequence: 1, logTime: 0n, publishTime: 0n, data: encodeCdrFloat64(10.0) },
        { channelId: 1, sequence: 2, logTime: 100_000_000n, publishTime: 100_000_000n, data: encodeCdrFloat64(11.0) },
        { channelId: 1, sequence: 3, logTime: 200_000_000n, publishTime: 200_000_000n, data: encodeCdrFloat64(12.0) },
      ],
    });
    const diags = lintMcap(parseMcap(buf));
    assert.equal(diags.length, 0);
  });

  it("should report M9701 invalid magic, M9702 truncated record, and M9703 unsupported compression", () => {
    const badMagic = parseMcap(new Uint8Array(32));
    assert.ok(lintMcap(badMagic).some((d) => d.code === "M9701"));

    // Truncated record right after leading magic
    const trunc = new Uint8Array(MCAP_MAGIC.length + 12 + MCAP_MAGIC.length);
    trunc.set(MCAP_MAGIC, 0);
    trunc[MCAP_MAGIC.length] = McapOpcode.MESSAGE;
    new DataView(trunc.buffer).setBigUint64(MCAP_MAGIC.length + 1, 9999n, true);
    trunc.set(MCAP_MAGIC, trunc.length - MCAP_MAGIC.length);
    assert.ok(lintMcap(parseMcap(trunc)).some((d) => d.code === "M9702"));

    const docWithLz4: McapDocument = {
      header: { profile: "ros2", library: "test" },
      schemas: new Map(),
      channels: new Map([[1, { id: 1, schemaId: 0, topic: "/x", messageEncoding: "json", metadata: {} }]]),
      messages: [
        {
          channelId: 1,
          sequence: 1,
          logTime: 0n,
          publishTime: 0n,
          data: new TextEncoder().encode('{"v":1}'),
        },
      ],
      chunks: [{ messageStartTime: 0n, messageEndTime: 0n, compression: "lz4", uncompressedSize: 10n }],
      parseErrors: [],
    };
    assert.ok(lintMcap(docWithLz4).some((d) => d.code === "M9703"));
  });

  it("should report M9704 unknown channel, M9705 unknown schema, M9706 non-monotonic logTime, M9707 clock skew", () => {
    const doc: McapDocument = {
      header: { profile: "ros2", library: "test" },
      schemas: new Map([[1, { id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg", data: new Uint8Array(0) }]]),
      channels: new Map([
        [1, { id: 1, schemaId: 1, topic: "/valid", messageEncoding: "cdr", metadata: {} }],
        [2, { id: 2, schemaId: 99, topic: "/missing_schema", messageEncoding: "cdr", metadata: {} }],
      ]),
      messages: [
        { channelId: 999, sequence: 1, logTime: 0n, publishTime: 0n, data: new Uint8Array(0) }, // M9704
        { channelId: 1, sequence: 1, logTime: 1_000_000_000n, publishTime: 1_000_000_000n, data: encodeCdrFloat64(1) },
        {
          channelId: 1,
          sequence: 2,
          logTime: 500_000_000n, // M9706 retrograde
          publishTime: 3_000_000_000n, // M9707 skew 2.5s > 1.0s
          data: encodeCdrFloat64(2),
        },
      ],
      chunks: [],
      parseErrors: [],
    };

    const diags = lintMcap(doc);
    assert.ok(diags.some((d) => d.code === "M9704"));
    assert.ok(diags.some((d) => d.code === "M9705"));
    assert.ok(diags.some((d) => d.code === "M9706"));
    assert.ok(diags.some((d) => d.code === "M9707"));
  });

  it("should report M9708 sequence/sampling dropout gap, M9709 NaN/Inf payload, and M9710 empty recording", () => {
    const doc: McapDocument = {
      header: { profile: "ros2", library: "test" },
      schemas: new Map([[1, { id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg", data: new Uint8Array(0) }]]),
      channels: new Map([[1, { id: 1, schemaId: 1, topic: "/speed", messageEncoding: "cdr", metadata: {} }]]),
      messages: [
        { channelId: 1, sequence: 1, logTime: 0n, publishTime: 0n, data: encodeCdrFloat64(10.0) },
        {
          channelId: 1,
          sequence: 2,
          logTime: 100_000_000n,
          publishTime: 100_000_000n,
          data: encodeCdrFloat64(Number.NaN),
        }, // M9709
        { channelId: 1, sequence: 10, logTime: 200_000_000n, publishTime: 200_000_000n, data: encodeCdrFloat64(12.0) }, // M9708
      ],
      chunks: [],
      parseErrors: [],
    };

    const diags = lintMcap(doc);
    assert.ok(diags.some((d) => d.code === "M9708"));
    assert.ok(diags.some((d) => d.code === "M9709"));

    const emptyBuf = writeMcap({
      schemas: [{ id: 1, name: "std_msgs/msg/Float64" }],
      channels: [{ id: 1, schemaId: 1, topic: "/empty" }],
      messages: [],
    });
    const emptyDiags = lintMcap(parseMcap(emptyBuf));
    assert.ok(emptyDiags.some((d) => d.code === "M9710"));
  });
});

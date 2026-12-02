// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeCdrFloat64, encodeCdrOdometry } from "../src/parser/cdr-codec.js";
import { decodeMcapMessage, MCAP_MAGIC, McapOpcode, parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";

describe("MCAP Binary Parser", () => {
  it("should parse an uncompressed MCAP recording with Header, Schema, Channel, Message, and Statistics", () => {
    const buf = writeMcap({
      header: { profile: "ros2", library: "test-suite" },
      schemas: [
        { id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg", data: "float64 data\n" },
        { id: 2, name: "nav_msgs/msg/Odometry", encoding: "ros2msg", data: "" },
      ],
      channels: [
        { id: 1, schemaId: 1, topic: "/speed", messageEncoding: "cdr", metadata: { qos: "reliable" } },
        { id: 2, schemaId: 2, topic: "/ego/odom", messageEncoding: "cdr" },
      ],
      messages: [
        {
          channelId: 1,
          sequence: 1,
          logTime: 1_000_000_000n,
          publishTime: 1_000_000_000n,
          data: encodeCdrFloat64(12.5),
        },
        {
          channelId: 2,
          sequence: 1,
          logTime: 1_050_000_000n,
          publishTime: 1_050_000_000n,
          data: encodeCdrOdometry({
            header: { stamp: { sec: 1, nanosec: 50_000_000 }, frameId: "map" },
            childFrameId: "base_link",
            pose: { position: { x: 10.0, y: 0.5, z: 0.0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
            twist: { linear: { x: 12.5, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } },
          }),
        },
      ],
    });

    const doc = parseMcap(buf);
    assert.equal(doc.parseErrors.length, 0);
    assert.equal(doc.header.profile, "ros2");
    assert.equal(doc.header.library, "test-suite");
    assert.equal(doc.schemas.size, 2);
    assert.equal(doc.channels.size, 2);
    assert.equal(doc.channels.get(1)?.metadata["qos"], "reliable");
    assert.equal(doc.messages.length, 2);
    assert.equal(doc.statistics?.messageCount, 2n);

    const decoded0 = decodeMcapMessage(doc, doc.messages[0]!) as { data: number };
    assert.equal(decoded0.data, 12.5);
    const decoded1 = decodeMcapMessage(doc, doc.messages[1]!) as { pose: { pose: { position: { x: number } } } };
    assert.equal(decoded1.pose.pose.position.x, 10.0);
  });

  it("should parse zlib-compressed Chunk records and report M9703 on unsupported compression", () => {
    const compressedBuf = writeMcap(
      {
        schemas: [{ id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg" }],
        channels: [{ id: 1, schemaId: 1, topic: "/accel", messageEncoding: "cdr" }],
        messages: [
          { channelId: 1, sequence: 1, logTime: 0n, data: encodeCdrFloat64(1.5) },
          { channelId: 1, sequence: 2, logTime: 100_000_000n, data: encodeCdrFloat64(2.5) },
        ],
      },
      { chunked: true, compression: "zlib" },
    );

    const doc = parseMcap(compressedBuf);
    assert.equal(doc.parseErrors.length, 0);
    assert.equal(doc.chunks.length, 1);
    assert.equal(doc.chunks[0]?.compression, "zlib");
    assert.equal(doc.messages.length, 2);

    // Craft a chunk declaring unsupported "zstd" compression
    const encoder = new TextEncoder();
    const compBytes = encoder.encode("zstd");
    const chunkPayload = new Uint8Array(8 + 8 + 8 + 4 + 4 + compBytes.length + 8 + 4);
    const dv = new DataView(chunkPayload.buffer);
    dv.setBigUint64(0, 0n, true);
    dv.setBigUint64(8, 100n, true);
    dv.setBigUint64(16, 4n, true);
    dv.setUint32(24, 0, true);
    dv.setUint32(28, compBytes.length, true);
    chunkPayload.set(compBytes, 32);
    dv.setBigUint64(32 + compBytes.length, 4n, true);

    const raw = new Uint8Array(MCAP_MAGIC.length + 9 + chunkPayload.length + MCAP_MAGIC.length);
    raw.set(MCAP_MAGIC, 0);
    raw[MCAP_MAGIC.length] = McapOpcode.CHUNK;
    new DataView(raw.buffer).setBigUint64(MCAP_MAGIC.length + 1, BigInt(chunkPayload.length), true);
    raw.set(chunkPayload, MCAP_MAGIC.length + 9);
    raw.set(MCAP_MAGIC, raw.length - MCAP_MAGIC.length);

    const zstdDoc = parseMcap(raw);
    assert.ok(zstdDoc.parseErrors.some((e) => e.code === "M9703"));
  });
});

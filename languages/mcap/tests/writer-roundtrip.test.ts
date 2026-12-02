// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeCdrFloat64, encodeCdrTwist } from "../src/parser/cdr-codec.js";
import { decodeMcapMessage, parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";

describe("MCAP Writer Round-Trip", () => {
  it("should produce deterministic byte-identical output and round-trip unchunked and chunked files", () => {
    const spec = {
      header: { profile: "ros2", library: "modelscript-mcap-test" },
      schemas: [
        { id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg", data: "float64 data" },
        { id: 2, name: "geometry_msgs/msg/Twist", encoding: "ros2msg", data: "" },
      ],
      channels: [
        { id: 1, schemaId: 1, topic: "/battery/soc", messageEncoding: "cdr" },
        { id: 2, schemaId: 2, topic: "/cmd_vel", messageEncoding: "cdr" },
        { id: 3, schemaId: 0, topic: "/events", messageEncoding: "json" },
      ],
      messages: [
        { channelId: 1, sequence: 1, logTime: 100_000_000n, data: encodeCdrFloat64(88.5) },
        {
          channelId: 2,
          sequence: 1,
          logTime: 200_000_000n,
          data: encodeCdrTwist({ linear: { x: 1.5, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0.2 } }),
        },
        {
          channelId: 3,
          sequence: 1,
          logTime: 300_000_000n,
          data: new TextEncoder().encode(JSON.stringify({ mode: "auto", active: 1 })),
        },
      ],
    };

    const directA = writeMcap(spec);
    const directB = writeMcap(spec);
    assert.deepEqual(directA, directB);

    const parsedDirect = parseMcap(directA);
    assert.equal(parsedDirect.parseErrors.length, 0);
    assert.equal(parsedDirect.messages.length, 3);
    assert.equal((decodeMcapMessage(parsedDirect, parsedDirect.messages[0]!) as { data: number }).data, 88.5);
    assert.equal(
      (decodeMcapMessage(parsedDirect, parsedDirect.messages[1]!) as { angular: { z: number } }).angular.z,
      0.2,
    );
    assert.equal((decodeMcapMessage(parsedDirect, parsedDirect.messages[2]!) as { active: number }).active, 1);

    const chunkedZlib = writeMcap(spec, { chunked: true, compression: "zlib", maxChunkMessages: 2 });
    const parsedChunked = parseMcap(chunkedZlib);
    assert.equal(parsedChunked.parseErrors.length, 0);
    assert.equal(parsedChunked.chunks.length, 2);
    assert.equal(parsedChunked.messages.length, 3);
    assert.equal((decodeMcapMessage(parsedChunked, parsedChunked.messages[0]!) as { data: number }).data, 88.5);
  });
});

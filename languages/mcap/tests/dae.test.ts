// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerMcapToDae } from "../src/dae/mcap-to-dae.js";
import { encodeCdrFloat64 } from "../src/parser/cdr-codec.js";
import { parseMcap } from "../src/parser/mcap-parser.js";
import { writeMcap } from "../src/parser/mcap-writer.js";

describe("MCAP Linear-Memory DAE Lowering", () => {
  it("should lower MCAP decoded channels into DAEBuilder variables and equations", () => {
    const buf = writeMcap({
      schemas: [{ id: 1, name: "std_msgs/msg/Float64", encoding: "ros2msg" }],
      channels: [
        { id: 1, schemaId: 1, topic: "/vehicle/velocity", messageEncoding: "cdr" },
        { id: 2, schemaId: 1, topic: "/vehicle/steering", messageEncoding: "cdr" },
      ],
      messages: [
        { channelId: 1, sequence: 1, logTime: 0n, data: encodeCdrFloat64(18.5) },
        { channelId: 2, sequence: 1, logTime: 0n, data: encodeCdrFloat64(0.05) },
      ],
    });

    const doc = parseMcap(buf);
    const dae = lowerMcapToDae(doc, { modelName: "VehicleLog" });
    assert.equal(dae.varCount, 3); // time + vehicle_velocity + vehicle_steering
    assert.equal(dae.eqCount, 2);
    assert.ok(dae.lookupVariable("vehicle_velocity") >= 0);
    assert.ok(dae.lookupVariable("vehicle_steering") >= 0);

    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("vehicle_velocity"));
    assert.ok(printed.includes("vehicle_steering"));
  });
});

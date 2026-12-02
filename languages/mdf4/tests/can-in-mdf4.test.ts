// SPDX-License-Identifier: AGPL-3.0-or-later

import { encodeCanFrame, parseDbc } from "@modelscript/can-dbc";
import { StlMonitor } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeCanBusFromMdf4, parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";

describe("CAN-in-MDF4 Bus Decoding & STL Verification", () => {
  it("should decode raw CAN frames from .mf4 using @modelscript/can-dbc and evaluate STL", () => {
    const dbc = parseDbc(`VERSION "1.0"
BU_: BMS VCU
BO_ 256 PackStatus: 8 BMS
 SG_ PackVoltage : 0|16@1+ (0.1,0) [0|1000] "V" VCU
 SG_ PackCurrent : 16|16@1- (0.1,0) [-1500|1500] "A" VCU
BO_ 512 DriveState: 8 VCU
 SG_ MotorSpeed : 0|16@1+ (1,0) [0|20000] "rpm" BMS
`);

    const frames = [
      { t: 0.0, id: 256, bytes: encodeCanFrame(dbc, 256, { PackVoltage: 400.0, PackCurrent: 50.0 }) },
      { t: 0.1, id: 512, bytes: encodeCanFrame(dbc, 512, { MotorSpeed: 3000 }) },
      { t: 0.2, id: 256, bytes: encodeCanFrame(dbc, 256, { PackVoltage: 398.5, PackCurrent: 120.5 }) },
      { t: 0.3, id: 512, bytes: encodeCanFrame(dbc, 512, { MotorSpeed: 4500 }) },
    ];

    const mf4Buf = writeMdf4([
      {
        name: "CAN_Log",
        times: frames.map((f) => f.t),
        channels: [
          {
            name: "CAN_DataFrame.ID",
            dataType: "uint_le",
            bitCount: 32,
            values: frames.map((f) => f.id),
          },
          {
            name: "CAN_DataFrame.DataBytes",
            dataType: "byte_array",
            bitCount: 64,
            rawBytes: frames.map((f) => f.bytes),
          },
        ],
      },
    ]);

    const doc = parseMdf4(mf4Buf);
    const trace = decodeCanBusFromMdf4(doc, dbc);

    assert.equal(trace.time.length, 4);
    assert.ok(Math.abs(trace.signals["PackVoltage"]![0]! - 400.0) <= 1e-6);
    assert.ok(Math.abs(trace.signals["PackVoltage"]![2]! - 398.5) <= 1e-6);
    // ZOH check at t=0.3 where 256 wasn't sent:
    assert.ok(Math.abs(trace.signals["PackCurrent"]![3]! - 120.5) <= 1e-6);
    assert.ok(Math.abs(trace.signals["MotorSpeed"]![3]! - 4500) <= 1e-6);

    const spec = StlMonitor.always([0, 0.3], StlMonitor.predicate("PackVoltage", ">=", 395.0));
    const res = StlMonitor.evaluate(spec, trace);
    assert.equal(res.isSatisfied, true);
    assert.ok(Math.abs(res.robustness - 3.5) <= 1e-6);
  });
});

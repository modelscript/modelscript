// SPDX-License-Identifier: AGPL-3.0-or-later

import { encodeCanFrame, parseDbc } from "@modelscript/can-dbc";
import { StlMonitor } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerMdf4ToDae } from "../src/dae/mdf4-to-dae.js";
import { lintMdf4 } from "../src/lints/mdf4-linter.js";
import { decodeCanBusFromMdf4, extractTrajectoryTrace, parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";

describe("MDF4 Integration & Numerical Benchmark", () => {
  it("should process compressed 500-sample HIL CAN + analog recording within numerical tolerance", () => {
    const dbc = parseDbc(`VERSION "1.0"
BU_: ECU
BO_ 256 MotorFeedback: 8 ECU
 SG_ MotorRpm : 0|16@1+ (0.5,0) [0|32767.5] "rpm" ECU
 SG_ BusCurrent : 23|16@0- (0.1,0) [-3276.8|3276.7] "A" ECU
`);

    const n = 500;
    const times = Float64Array.from({ length: n }, (_, i) => i * 0.002);
    const rpmRef = Float64Array.from({ length: n }, (_, i) => 1500 + 500 * Math.sin(i * 0.05));
    const curRef = Float64Array.from({ length: n }, (_, i) => 80 * Math.cos(i * 0.05));
    const canIds = new Float64Array(n).fill(256);
    const canPayloads: Uint8Array[] = [];

    for (let i = 0; i < n; i++) {
      canPayloads.push(
        encodeCanFrame(dbc, 256, {
          MotorRpm: rpmRef[i]!,
          BusCurrent: curRef[i]!,
        }),
      );
    }

    const buf = writeMdf4(
      [
        {
          name: "CAN_Frames",
          times,
          channels: [
            { name: "CAN_DataFrame.ID", dataType: "uint_le", bitCount: 32, values: canIds },
            { name: "CAN_DataFrame.DataBytes", dataType: "byte_array", bitCount: 64, rawBytes: canPayloads },
          ],
        },
        {
          name: "AnalogSensors",
          times,
          channels: [
            {
              name: "DcLinkVoltage",
              unit: "V",
              dataType: "float_le",
              bitCount: 64,
              values: times.map((t) => 400 - 2 * t),
            },
          ],
        },
      ],
      { compress: true },
    );

    const doc = parseMdf4(buf);
    const diags = lintMdf4(doc);
    assert.equal(diags.length, 0);

    const canTrace = decodeCanBusFromMdf4(doc, dbc);
    let maxRpmErr = 0;
    let maxCurErr = 0;
    for (let i = 0; i < n; i++) {
      maxRpmErr = Math.max(maxRpmErr, Math.abs(canTrace.signals["MotorRpm"]![i]! - rpmRef[i]!));
      maxCurErr = Math.max(maxCurErr, Math.abs(canTrace.signals["BusCurrent"]![i]! - curRef[i]!));
    }
    assert.ok(maxRpmErr <= 0.25);
    assert.ok(maxCurErr <= 0.05);

    const analogTrace = extractTrajectoryTrace(doc, ["DcLinkVoltage"]);
    const stlRes = StlMonitor.evaluate(
      StlMonitor.always([0, 0.998], StlMonitor.predicate("DcLinkVoltage", ">=", 397.0)),
      analogTrace,
    );
    assert.equal(stlRes.isSatisfied, true);

    const dae = lowerMdf4ToDae(doc);
    assert.ok(dae.lookupVariable("DcLinkVoltage") >= 0);
  });
});

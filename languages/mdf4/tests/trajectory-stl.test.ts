// SPDX-License-Identifier: AGPL-3.0-or-later

import { StlMonitor } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractTrajectoryTrace, parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";

describe("MDF4 TrajectoryTrace & StlMonitor Verification", () => {
  it("should evaluate STL Always and Eventually specifications on extracted MDF4 traces", () => {
    const buf = writeMdf4([
      {
        name: "BatteryTest",
        times: [0.0, 0.1, 0.2, 0.3, 0.4, 0.5],
        channels: [
          { name: "PackVoltage", unit: "V", values: [398, 400, 402, 401, 399, 400] },
          { name: "FaultFlag", unit: "", values: [0, 0, 0, 1, 0, 0] },
        ],
      },
    ]);

    const doc = parseMdf4(buf);
    const trace = extractTrajectoryTrace(doc);

    const safeVoltage = StlMonitor.always(
      [0, 0.5],
      StlMonitor.and(StlMonitor.predicate("PackVoltage", ">=", 390), StlMonitor.predicate("PackVoltage", "<=", 410)),
    );
    const safeRes = StlMonitor.evaluate(safeVoltage, trace);
    assert.equal(safeRes.isSatisfied, true);
    assert.ok(Math.abs(safeRes.robustness - 8.0) <= 1e-9);

    const noFault = StlMonitor.always([0, 0.5], StlMonitor.predicate("FaultFlag", "<=", 0.5));
    const faultRes = StlMonitor.evaluate(noFault, trace);
    assert.equal(faultRes.isSatisfied, false);
    assert.ok(faultRes.robustness < 0);
  });
});

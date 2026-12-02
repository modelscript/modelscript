// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerMdf4ToDae } from "../src/dae/mdf4-to-dae.js";
import { parseMdf4 } from "../src/parser/mdf4-parser.js";
import { writeMdf4 } from "../src/parser/mdf4-writer.js";

describe("MDF4 Linear-Memory DAE Arena Lowering", () => {
  it("should lower MDF4 measurement channels into DAEBuilder", () => {
    const buf = writeMdf4([
      {
        name: "Dyno",
        times: [0, 0.1, 0.2],
        channels: [
          { name: "MotorTorque", unit: "Nm", values: [120.5, 130.0, 140.0] },
          { name: "DcBusVoltage", unit: "V", values: [400.0, 399.5, 399.0] },
        ],
      },
    ]);

    const doc = parseMdf4(buf);
    const dae = lowerMdf4ToDae(doc, { modelName: "DynoReplay" });

    assert.equal(dae.varCount, 3); // time + 2 value channels
    assert.equal(dae.eqCount, 2);
    assert.ok(dae.lookupVariable("time") >= 0);
    assert.ok(dae.lookupVariable("MotorTorque") >= 0);
    assert.ok(dae.lookupVariable("DcBusVoltage") >= 0);

    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("MotorTorque = 120.5;"));
    assert.ok(printed.includes("DcBusVoltage = 400.0;") || printed.includes("DcBusVoltage = 400;"));
  });
});

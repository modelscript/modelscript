// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDbc } from "../src/parser/dbc-parser.js";
import { dbcToAutosarArxml } from "../src/projections/dbc-to-autosar.js";
import { dbcToModelica } from "../src/projections/dbc-to-modelica.js";

describe("CAN-DBC Projections (AUTOSAR ARXML & Modelica)", () => {
  const doc = parseDbc(
    `VERSION "1.0"
BU_: VCU BMS
BO_ 256 VehicleSpeed: 8 VCU
 SG_ WheelSpeedFL : 0|16@1+ (0.01,0) [0|300] "km/h" BMS
 SG_ YawRate : 23|16@0- (0.1,-100) [-100|100] "deg/s" BMS
`,
    "chassis.dbc",
  );

  it("should export valid AUTOSAR ARXML with I-SIGNAL-I-PDU and I-SIGNAL elements", () => {
    const arxml = dbcToAutosarArxml(doc);
    assert.ok(arxml.includes("<AUTOSAR"));
    assert.ok(arxml.includes("<I-SIGNAL-I-PDU>"));
    assert.ok(arxml.includes("<I-SIGNAL>"));
    assert.ok(arxml.includes("<COMPU-METHOD>"));
    assert.ok(arxml.includes("<CAN-FRAME>"));
    assert.ok(arxml.includes("VehicleSpeed_WheelSpeedFL"));
    assert.ok(arxml.includes("MOST-SIGNIFICANT-BYTE-FIRST"));
    assert.ok(arxml.includes("MOST-SIGNIFICANT-BYTE-LAST"));
  });

  it("should export Modelica 3.x signal-bus model with scaling equations", () => {
    const mo = dbcToModelica(doc);
    assert.ok(mo.includes("model chassis"));
    assert.ok(mo.includes("input Real VehicleSpeed_WheelSpeedFL_raw"));
    assert.ok(mo.includes("output Real VehicleSpeed_WheelSpeedFL"));
    assert.ok(mo.includes('unit = "km/h"'));
    assert.ok(mo.includes("VehicleSpeed_YawRate = VehicleSpeed_YawRate_raw * (0.1) + (-100);"));
    assert.ok(mo.includes("end chassis;"));
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dbcToAutosarArxml,
  dbcToModelica,
  decodeCanFrame,
  encodeCanFrame,
  lintDbc,
  lowerDbcToDae,
  parseDbc,
} from "../src/index.js";

describe("CAN-DBC End-to-End Integration", () => {
  it("should run full DBC pipeline: parse -> lint -> encode/decode -> DAE -> ARXML/Modelica", () => {
    const evDbc = `VERSION "2.0"
BU_: VCU BMS Inverter
BA_DEF_ "Baudrate" INT 10000 1000000;
BA_DEF_ BO_ "GenMsgCycleTime" INT 0 65535;
BA_ "Baudrate" 500000;

BO_ 256 DriveCmd: 8 VCU
 SG_ TorqueCmd : 0|16@1- (0.1,0) [-500|500] "Nm" Inverter
 SG_ SpeedLimit : 23|16@0+ (1,0) [0|20000] "rpm" Inverter
BA_ "GenMsgCycleTime" BO_ 256 10;

BO_ 2147484160 BatteryTelemetry: 12 BMS
 SG_ PackVoltage : 0|16@1+ (0.1,0) [0|1000] "V" VCU
 SG_ PackCurrent : 16|16@1- (0.1,0) [-1500|1500] "A" VCU
 SG_ MaxCellTemp : 32|8@1+ (0.5,-40) [-40|87.5] "degC" VCU
BA_ "GenMsgCycleTime" BO_ 2147484160 20;
`;

    const doc = parseDbc(evDbc, "ev_can.dbc");
    const diags = lintDbc(doc);
    assert.equal(diags.length, 0);

    const cmdPayload = encodeCanFrame(doc, 256, { TorqueCmd: -180.5, SpeedLimit: 12500 });
    const cmdDecoded = decodeCanFrame(doc, 256, cmdPayload);
    assert.ok(Math.abs((cmdDecoded["TorqueCmd"] ?? 0) - -180.5) <= 1e-6);
    assert.ok(Math.abs((cmdDecoded["SpeedLimit"] ?? 0) - 12500) <= 1e-6);

    const bmsPayload = encodeCanFrame(doc, 0x200, { PackVoltage: 402.3, PackCurrent: -215.4, MaxCellTemp: 32.5 }, true);
    assert.equal(bmsPayload.length, 12);
    const bmsDecoded = decodeCanFrame(doc, 0x200, bmsPayload, true);
    assert.ok(Math.abs((bmsDecoded["PackVoltage"] ?? 0) - 402.3) <= 1e-6);
    assert.ok(Math.abs((bmsDecoded["PackCurrent"] ?? 0) - -215.4) <= 1e-6);
    assert.ok(Math.abs((bmsDecoded["MaxCellTemp"] ?? 0) - 32.5) <= 1e-6);

    const dae = lowerDbcToDae(doc);
    assert.equal(dae.eqCount, 5);
    assert.ok(dbcToAutosarArxml(doc).includes("BatteryTelemetry_PackVoltage"));
    assert.ok(dbcToModelica(doc).includes("DriveCmd_TorqueCmd"));
  });
});

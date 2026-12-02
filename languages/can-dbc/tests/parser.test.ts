// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeDbcCanId, parseDbc } from "../src/parser/dbc-parser.js";

const SAMPLE_DBC = `VERSION "1.0"

NS_ :
  NS_DESC_
  CM_
  BA_DEF_
  BA_
  VAL_

BS_: 500000 : 1,2

BU_: VCU BMS Inverter

BO_ 256 EngineData: 8 VCU
 SG_ EngineSpeed : 0|16@1+ (0.25,0) [0|16383.75] "rpm" Inverter,BMS
 SG_ CoolantTemp : 16|8@1- (1,-40) [-40|215] "degC" Inverter
 SG_ TorqueReq : 31|16@0- (0.1,-500) [-500|500] "Nm" Inverter

BO_ 2147484928 BmsExtended: 64 BMS
 SG_ MuxSelector M : 0|8@1+ (1,0) [0|255] "" VCU
 SG_ CellVoltage0 m0 : 8|16@1+ (0.001,0) [0|5] "V" VCU
 SG_ CellTemp0 m1 : 8|8@1- (0.5,-40) [-40|85] "degC" VCU

CM_ "EV Powertrain CAN Network";
CM_ BU_ BMS "Battery Management System ECU";
CM_ BO_ 256 "Primary powertrain status frame";
CM_ SG_ 256 EngineSpeed "Motor shaft rotational speed";

BA_DEF_ "Baudrate" INT 10000 1000000;
BA_DEF_ BO_ "GenMsgCycleTime" INT 0 65535;
BA_DEF_DEF_ "Baudrate" 500000;
BA_DEF_DEF_ "GenMsgCycleTime" 10;
BA_ "Baudrate" 500000;
BA_ "GenMsgCycleTime" BO_ 256 20;

VAL_ 256 CoolantTemp 0 "Normal" 1 "Warm" 2 "Hot" ;
`;

describe("CAN-DBC Parser", () => {
  it("should parse version, NS_, BS_, BU_, BO_, and SG_ sections", () => {
    const doc = parseDbc(SAMPLE_DBC, "powertrain.dbc");
    assert.equal(doc.version, "1.0");
    assert.equal(doc.filename, "powertrain.dbc");
    assert.ok(doc.newSymbols.includes("CM_"));
    assert.ok(doc.newSymbols.includes("VAL_"));
    assert.equal(doc.bitTiming?.baudrate, 500000);
    assert.equal(doc.nodes.length, 3);
    assert.deepEqual(
      doc.nodes.map((n) => n.name),
      ["VCU", "BMS", "Inverter"],
    );
    assert.equal(doc.messages.length, 2);

    const engine = doc.messages[0]!;
    assert.equal(engine.id, 256);
    assert.equal(engine.isExtended, false);
    assert.equal(engine.name, "EngineData");
    assert.equal(engine.dlc, 8);
    assert.equal(engine.transmitter, "VCU");
    assert.equal(engine.signals.length, 3);

    const speed = engine.signals[0]!;
    assert.equal(speed.byteOrder, "intel");
    assert.equal(speed.isSigned, false);
    assert.equal(speed.factor, 0.25);
    assert.equal(speed.offset, 0);
    assert.equal(speed.unit, "rpm");
    assert.deepEqual(speed.receivers, ["Inverter", "BMS"]);

    const torque = engine.signals[2]!;
    assert.equal(torque.byteOrder, "motorola");
    assert.equal(torque.isSigned, true);
    assert.equal(torque.factor, 0.1);
    assert.equal(torque.offset, -500);
  });

  it("should decode 29-bit extended CAN IDs (0x80000000 flag) and multiplexed signals", () => {
    const decoded = decodeDbcCanId(0x80000500);
    assert.equal(decoded.isExtended, true);
    assert.equal(decoded.id, 0x500);

    const doc = parseDbc(SAMPLE_DBC);
    const bms = doc.messages[1]!;
    assert.equal(bms.isExtended, true);
    assert.equal(bms.id, 0x500);
    assert.equal(bms.dlc, 64);
    assert.equal(bms.signals[0]?.muxIndicator, "M");
    assert.equal(bms.signals[1]?.muxIndicator, 0);
    assert.equal(bms.signals[2]?.muxIndicator, 1);
  });

  it("should parse CM_, BA_DEF_, BA_, and VAL_ metadata", () => {
    const doc = parseDbc(SAMPLE_DBC);
    assert.equal(doc.nodes[1]?.comment, "Battery Management System ECU");
    assert.equal(doc.messages[0]?.comment, "Primary powertrain status frame");
    assert.equal(doc.messages[0]?.signals[0]?.comment, "Motor shaft rotational speed");
    assert.equal(doc.baudrate, 500000);
    assert.equal(doc.messages[0]?.signals[1]?.valueTable?.[2], "Hot");
    assert.ok(doc.attributes.some((a) => a.name === "GenMsgCycleTime" && a.value === 20));
  });
});

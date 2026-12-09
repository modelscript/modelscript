// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintDbc } from "../src/lints/dbc-linter.js";
import { parseDbc } from "../src/parser/dbc-parser.js";

describe("CAN-DBC Linter (M9601-M9612)", () => {
  it("should pass cleanly with zero diagnostics on a valid DBC", () => {
    const valid = `VERSION "1.0"
BU_: VCU BMS
BO_ 100 Status: 8 VCU
 SG_ Mux M : 0|8@1+ (1,0) [0|255] "" BMS
 SG_ CellA m0 : 8|16@1+ (0.001,0) [0|5] "V" BMS
 SG_ CellB m1 : 8|16@1+ (0.001,0) [0|5] "V" BMS
 SG_ PackTemp : 31|8@0+ (1,-40) [-40|125] "degC" Vector__XXX
BA_DEF_ BO_ "GenMsgCycleTime" INT 0 65535;
BA_ "GenMsgCycleTime" BO_ 100 100;
`;
    const diags = lintDbc(parseDbc(valid));
    assert.equal(diags.length, 0);
  });

  it("should detect M9601 duplicate message ID", () => {
    const dbc = `BU_: ECU1
BO_ 256 MsgA: 8 ECU1
 SG_ SigA : 0|8@1+ (1,0) [0|255] "" ECU1
BO_ 256 MsgB: 8 ECU1
 SG_ SigB : 0|8@1+ (1,0) [0|255] "" ECU1
`;
    const diags = lintDbc(parseDbc(dbc));
    assert.ok(diags.some((d) => d.code === "M9601"));
  });

  it("should detect M9602 overlapping Intel and Motorola signals", () => {
    const dbc = `BU_: ECU1
BO_ 101 OverlapIntel: 8 ECU1
 SG_ A : 0|12@1+ (1,0) [0|4095] "" ECU1
 SG_ B : 8|8@1+ (1,0) [0|255] "" ECU1
BO_ 102 OverlapMoto: 8 ECU1
 SG_ M1 : 7|16@0+ (1,0) [0|65535] "" ECU1
 SG_ M2 : 12|8@0+ (1,0) [0|255] "" ECU1
`;
    const diags = lintDbc(parseDbc(dbc));
    const m9602 = diags.filter((d) => d.code === "M9602");
    assert.equal(m9602.length, 2);
  });

  it("should detect M9603 signal exceeding DLC and M9604 invalid DLC", () => {
    const dbc = `BU_: ECU1
BO_ 103 OverflowDlc: 8 ECU1
 SG_ TooWide : 56|16@1+ (1,0) [0|65535] "" ECU1
BO_ 104 BadDlc: 65 ECU1
 SG_ OkSig : 0|8@1+ (1,0) [0|255] "" ECU1
`;
    const diags = lintDbc(parseDbc(dbc));
    assert.ok(diags.some((d) => d.code === "M9603"));
    assert.ok(diags.some((d) => d.code === "M9604"));
  });

  it("should detect M9605 unknown transmitter/receiver, M9606 invalid range, M9607 invalid factor/bitLength", () => {
    const dbc = `BU_: ECU1
BO_ 105 BadRefs: 8 GhostTx
 SG_ BadSig : 0|0@1+ (0,0) [100|10] "V" GhostRx
`;
    const diags = lintDbc(parseDbc(dbc));
    assert.ok(diags.some((d) => d.code === "M9605" && d.message.includes("GhostTx")));
    assert.ok(diags.some((d) => d.code === "M9605" && d.message.includes("GhostRx")));
    assert.ok(diags.some((d) => d.code === "M9606"));
    assert.ok(diags.filter((d) => d.code === "M9607").length >= 2);
  });

  it("should detect M9608 duplicate signal name and M9609 missing multiplexer switch", () => {
    const dbc = `BU_: ECU1
BO_ 106 BadSignals: 8 ECU1
 SG_ DupSig : 0|8@1+ (1,0) [0|255] "" ECU1
 SG_ DupSig : 8|8@1+ (1,0) [0|255] "" ECU1
 SG_ OrphanMux m0 : 16|8@1+ (1,0) [0|255] "" ECU1
`;
    const diags = lintDbc(parseDbc(dbc));
    assert.ok(diags.some((d) => d.code === "M9608"));
    assert.ok(diags.some((d) => d.code === "M9609"));
  });

  it("should emit M9610 bus utilization warning when bus load exceeds 80%", () => {
    const dbc = `BU_: ECU1
BA_DEF_ "Baudrate" INT 10000 1000000;
BA_DEF_ BO_ "GenMsgCycleTime" INT 0 65535;
BA_ "Baudrate" 100000;
BO_ 200 Heavy1: 8 ECU1
 SG_ S1 : 0|16@1+ (1,0) [0|65535] "" ECU1
BA_ "GenMsgCycleTime" BO_ 200 1;
`;
    const diags = lintDbc(parseDbc(dbc));
    const warn = diags.find((d) => d.code === "M9610");
    assert.ok(warn);
    assert.equal(warn.severity, "warning");
  });

  it("should detect M9611 bit-width overflow and ignore [0|0] unspecified bounds", () => {
    const truncated = `BU_: VCU Inverter
BO_ 256 TORQUE_CMD_FD: 16 VCU
 SG_ TorqueCmdL : 0|10@1+ (0.25,-500) [-450|450] "Nm" Inverter
 SG_ UnspecSig : 16|8@1+ (1,0) [0|0] "" Inverter
`;
    const diagsBad = lintDbc(parseDbc(truncated));
    const m9611 = diagsBad.filter((d) => d.code === "M9611");
    assert.equal(m9611.length, 1);
    assert.ok(m9611[0]!.message.includes("TorqueCmdL"));

    const valid12Bit = truncated.replace("0|10@1+", "0|12@1+");
    const diagsOk = lintDbc(parseDbc(valid12Bit));
    assert.equal(diagsOk.filter((d) => d.code === "M9611").length, 0);
  });

  it("should detect M9612 missing E2E protection on ASIL/E2E-protected frames", () => {
    const missingCrc = `BU_: VCU Inverter
BA_DEF_ BO_ "E2EProfile" STRING ;
BO_ 256 TORQUE_CMD_FD: 16 VCU
 SG_ TorqueCmdL : 0|12@1+ (0.25,-500) [-450|450] "Nm" Inverter
 SG_ AliveCounter : 32|4@1+ (1,0) [0|15] "" Inverter
BA_ "E2EProfile" BO_ 256 "Profile05";
`;
    const diagsBad = lintDbc(parseDbc(missingCrc));
    const m9612 = diagsBad.filter((d) => d.code === "M9612");
    assert.equal(m9612.length, 1);
    assert.ok(m9612[0]!.message.includes("CRC/checksum"));

    const withCrc = missingCrc.replace(
      ' SG_ AliveCounter : 32|4@1+ (1,0) [0|15] "" Inverter',
      ' SG_ AliveCounter : 32|4@1+ (1,0) [0|15] "" Inverter\n SG_ CRC8_E2E : 40|8@1+ (1,0) [0|255] "" Inverter',
    );
    const diagsOk = lintDbc(parseDbc(withCrc));
    assert.equal(diagsOk.filter((d) => d.code === "M9612").length, 0);
  });
});

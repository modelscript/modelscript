// SPDX-License-Identifier: AGPL-3.0-or-later

import { printArenaDAE } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerDbcToDae } from "../src/dae/dbc-to-dae.js";
import { parseDbc } from "../src/parser/dbc-parser.js";

describe("CAN-DBC Linear-Memory DAE Arena Lowering", () => {
  it("should lower DBC signals and scaling equations into DAEBuilder", () => {
    const dbc = `VERSION "1.0"
BU_: VCU BMS
BO_ 256 Motor: 8 VCU
 SG_ Speed : 0|16@1+ (0.25,0) [0|16383.75] "rpm" BMS
 SG_ Temp : 16|8@1- (1,-40) [-40|215] "degC" BMS
`;
    const doc = parseDbc(dbc, "motor.dbc");
    const dae = lowerDbcToDae(doc);

    // 1 bus util param + 2 signals * (raw + phys) = 5 variables
    assert.equal(dae.varCount, 5);
    assert.equal(dae.eqCount, 2);
    assert.ok(dae.lookupVariable("can_bus_utilization_pct") >= 0);
    assert.ok(dae.lookupVariable("Motor_Speed") >= 0);
    assert.ok(dae.lookupVariable("Motor_Speed_raw") >= 0);
    assert.ok(dae.lookupVariable("Motor_Temp") >= 0);

    const printed = printArenaDAE(dae);
    assert.ok(printed.includes("Motor_Speed"));
    assert.ok(printed.includes("Motor_Speed_raw"));
    assert.ok(printed.includes("can_bus_utilization_pct"));
  });
});
